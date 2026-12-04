// Verifier, phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): the cost log's split into what was
// charged to a cap and what ViralFarm bore (REQ-TECH-24 as amended, REQ-TECH-21), from
// supabase/migrations/20261204040000_cost_log_split.sql and lib/ledger's settle (commit 9c60f81). Attacked past the
// Implementer's tests: the constraints on direct inserts; the split against the ledger's own spend entry for every
// settle in a seeded fuzz (sequential and raced); the back-fill of rows written before the migration; the cost
// report's refund of a failed job.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerSql, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, endJob, logProviderCost, stageOperationKey } from '../lib/ledger';
import { costReport } from '../lib/ops';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v4split', { poolSize: 20 })));
afterAll(async () => t?.drop());

const costLog = (callId?: string) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, ...(callId ? { callId } : {}) });

/** Every 'cap' row against its operation's spend entry: charged = min(cost, reserved micros) and the spend's credits = ceil(charged / 10,000). */
async function splitMismatches(db: pg.Pool) {
  const r = await db.query(
    `select c.id, c.operation_key, c.cost_micros::bigint as cost, c.charged_micros::bigint as ch, c.viralfarm_micros::bigint as vf,
            s.credits as spent, r.credits as reserved
       from cost_log c
       left join ledger_entries s on s.kind = 'spend' and s.operation_key = c.operation_key
       left join reservations r on r.operation_key = c.operation_key
      where c.borne_by = 'cap' and c.operation_key is not null
        and (s.id is null
             or c.charged_micros <> least(c.cost_micros, r.credits * 10000)
             or s.credits <> (c.charged_micros + 9999) / 10000
             or c.charged_micros + c.viralfarm_micros <> c.cost_micros)`,
  );
  const vf = await db.query(`select id from cost_log where borne_by = 'viralfarm' and charged_micros <> 0`);
  const capPerKey = await db.query(`select operation_key from cost_log where borne_by = 'cap' and operation_key is not null group by 1 having count(*) > 1`);
  return { capRows: r.rows, viralfarmCharged: vf.rows, twoCapRows: capPerKey.rows };
}

describe('verify4: the split on a direct insert (the migration\'s constraints and fill trigger)', () => {
  it('parts that do not add up, a negative part, a charged part on a ViralFarm row, or a part above the cost are refused; a missing part is filled', async () => {
    const ins = (cols: string, vals: string) =>
      t.pool.query(`insert into cost_log (provider, unit, units_used, cost_micros, borne_by${cols}) values ('p', 'u', 1, 100${vals}) returning charged_micros::int as ch, viralfarm_micros::int as vf`)
        .then((r) => r.rows[0], (e) => e.code);
    expect(await ins(`, charged_micros, viralfarm_micros`, `, 'cap', 60, 50`)).toBe('23514');
    expect(await ins(`, charged_micros, viralfarm_micros`, `, 'cap', 110, -10`)).toBe('23514');
    expect(await ins(`, charged_micros`, `, 'cap', 101`)).toBe('23514');
    expect(await ins(`, charged_micros`, `, 'viralfarm', 1`)).toBe('23514');
    expect(await ins(`, charged_micros, viralfarm_micros`, `, 'viralfarm', 0, 100`)).toEqual({ ch: 0, vf: 100 });
    expect(await ins(``, `, 'cap'`)).toEqual({ ch: 100, vf: 0 });
    expect(await ins(``, `, 'viralfarm'`)).toEqual({ ch: 0, vf: 100 });
    expect(await ins(`, viralfarm_micros`, `, 'cap', 30`)).toEqual({ ch: 70, vf: 30 });
    // and it stays append-only
    expect(await t.pool.query(`update cost_log set charged_micros = 0, viralfarm_micros = cost_micros where borne_by = 'cap'`).then(() => 'ok', (e) => e.code)).not.toBe('ok');
  });

  it('logProviderCost refuses a charged part above the cost, a fraction, or a charged part on a ViralFarm row', async () => {
    const base = { provider: 'p', unit: 'u', unitsUsed: 1, costMicros: 100 };
    await expect(logProviderCost(t.pool, { ...base, borneBy: 'cap', chargedMicros: 101 })).rejects.toThrow();
    await expect(logProviderCost(t.pool, { ...base, borneBy: 'cap', chargedMicros: 1.5 })).rejects.toThrow();
    await expect(logProviderCost(t.pool, { ...base, borneBy: 'cap', chargedMicros: -1 })).rejects.toThrow();
    await expect(logProviderCost(t.pool, { ...base, borneBy: 'viralfarm', chargedMicros: 1 })).rejects.toThrow();
  });
});

describe('verify4: the split written by settle agrees with the ledger', () => {
  it('seeded fuzz (4 seeds x 60 operations): costs around and far above the reservation, repeats, second runs, released keys; every cap row\'s charged part is min(cost, reserved) and its spend is that in credits rounded up', async () => {
    for (const seed of [1, 2, 3, 4]) {
      let s = seed * 48271;
      const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000_000 });
      for (let i = 0; i < 60; i++) {
        const key = `op:${randomUUID()}`;
        const reservedMicros = 1 + Math.floor(rnd() * usd(50));
        await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: reservedMicros, operationKey: key });
        const r = await t.pool.query(`select credits from reservations where operation_key = $1`, [key]);
        const resMicros = r.rows[0].credits * 10_000;
        const pick = rnd();
        const cost = pick < 0.3 ? resMicros - Math.floor(rnd() * 10_000) : pick < 0.5 ? resMicros : pick < 0.7 ? resMicros + 1 + Math.floor(rnd() * 10_000) : Math.floor(rnd() * resMicros * 5);
        if (rnd() < 0.15) await release(t.pool, { operationKey: key });
        const n = 1 + Math.floor(rnd() * 3);
        for (let k = 0; k < n; k++) {
          await settle(t.pool, { operationKey: key, actualCostMicros: Math.max(0, cost), costLog: costLog(rnd() < 0.5 ? 'a' : rnd() < 0.5 ? `b${k}` : undefined) });
        }
      }
    }
    expect(await splitMismatches(t.pool)).toEqual({ capRows: [], viralfarmCharged: [], twoCapRows: [] });
  });

  it('16 settles at once on one open key, costs drawn above and below the reservation, 5 seeds: one cap row, its split from the winner\'s cost; the others ViralFarm\'s in full', async () => {
    for (const seed of [5, 6, 7, 8, 9]) {
      let s = seed * 16807;
      const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      const { channelIds } = await makeCreator(t.pool, { autopilotCap: 1_000_000 });
      const key = `op:${randomUUID()}`;
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(20), operationKey: key });
      const costs = Array.from({ length: 16 }, () => Math.floor(rnd() * usd(40)));
      await Promise.all(costs.map((c, i) => settle(t.pool, { operationKey: key, actualCostMicros: c, costLog: costLog(`call-${i % 5}`) })));
      const rows = await t.pool.query(`select borne_by, cost_micros::int as c, charged_micros::int as ch, viralfarm_micros::int as vf from cost_log where operation_key = $1`, [key]);
      const cap = rows.rows.filter((x) => x.borne_by === 'cap');
      expect(cap).toHaveLength(1);
      expect(cap[0].ch).toBe(Math.min(cap[0].c, usd(20)));
      expect(rows.rows.filter((x) => x.borne_by === 'viralfarm').every((x) => x.ch === 0 && x.vf === x.c)).toBe(true);
      expect(rows.rows.length).toBeLessThanOrEqual(5);
    }
    expect(await splitMismatches(t.pool)).toEqual({ capRows: [], viralfarmCharged: [], twoCapRows: [] });
  });

  it('the cost report of a failed job refunds what was charged (not the whole cost): charged 50 credits of a 60-credit call, refunded 50, ViralFarm bears 60 net', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const jobId = randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(50), jobId, stage: 'render' });
    await settle(t.pool, { operationKey: stageOperationKey(jobId, 'render'), actualCostMicros: usd(60), costLog: costLog('attempt:1') });
    await endJob(t.pool, { jobId, endState: 'failed' });
    const rep = await costReport(t.pool, { jobId });
    expect(rep.totals).toMatchObject({
      providerCostMicros: usd(60), chargedToCapMicros: usd(50), borneByViralfarmMicros: usd(10), refundedMicros: usd(50),
      netChargedMicros: 0, netBorneByViralfarmMicros: usd(60),
    });
    expect(rep.totals.ledgerCredits).toEqual({ spent: 50, released: 50, net: 0 });
  });
});

describe('verify4: the back-fill of rows written before the split existed', () => {
  it('a database at 20261204030000 with cap rows (under, at and over the reservation; a settle whose spend was later offset; no operation key) and ViralFarm rows is migrated to the split the ledger recorded', async () => {
    const ADMIN_URL = process.env.DATABASE_URL as string;
    const name = `vf_v4backfill_${process.pid}_${Date.now() % 1_000_000}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const u = new URL(ADMIN_URL);
    u.pathname = '/' + name;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 4 });
    pool.on('error', () => {});
    try {
      const [shim, ...migrations] = ledgerSql();
      const old = migrations.slice(0, migrations.length - 3);
      const fresh = migrations.slice(migrations.length - 3);
      expect(fresh[0]).toMatch(/charged_micros/);
      await pool.query(shim);
      for (const m of old) await pool.query(m);
      const { channelIds } = await makeCreator(pool, { autopilotCap: 100_000 });
      const cases: { key: string; reserveCredits: number; cost: number; borne: 'cap' | 'viralfarm'; want: [number, number] }[] = [
        { key: 'k-under', reserveCredits: 50, cost: 495_000, borne: 'cap', want: [495_000, 0] },
        { key: 'k-at', reserveCredits: 50, cost: 500_000, borne: 'cap', want: [500_000, 0] },
        { key: 'k-over', reserveCredits: 50, cost: 600_000, borne: 'cap', want: [500_000, 100_000] },
        { key: 'k-offset', reserveCredits: 7, cost: 90_000, borne: 'cap', want: [70_000, 20_000] },
      ];
      const jobId = randomUUID();
      for (const c of cases) {
        const job = c.key === 'k-offset' ? { jobId, stage: 'render' } : {};
        await reserve(pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(c.reserveCredits), operationKey: c.key, ...job });
        await settle(pool, { operationKey: c.key, actualCostMicros: c.cost }); // no costLog: the old code's row is written by hand below
        await pool.query(`insert into cost_log (operation_key, provider, unit, units_used, cost_micros, borne_by, call_id) values ($1, 'p', 'u', 1, $2, $3, 'attempt:1')`, [c.key, c.cost, c.borne]);
        // a second run on the same key, ViralFarm's
        await pool.query(`insert into cost_log (operation_key, provider, unit, units_used, cost_micros, borne_by, call_id) values ($1, 'p', 'u', 1, 1234, 'viralfarm', 'attempt:2')`, [c.key]);
      }
      await endJob(pool, { jobId, endState: 'failed' });
      await pool.query(`insert into cost_log (provider, unit, units_used, cost_micros, borne_by) values ('p', 'u', 1, 777, 'cap'), ('p', 'u', 1, 888, 'viralfarm')`);
      for (const m of fresh) await pool.query(m);
      for (const c of cases) {
        const r = await pool.query(`select charged_micros::int as ch, viralfarm_micros::int as vf from cost_log where operation_key = $1 and call_id = 'attempt:1'`, [c.key]);
        expect([r.rows[0].ch, r.rows[0].vf], c.key).toEqual(c.want);
        const r2 = await pool.query(`select charged_micros::int as ch, viralfarm_micros::int as vf from cost_log where operation_key = $1 and call_id = 'attempt:2'`, [c.key]);
        expect([r2.rows[0].ch, r2.rows[0].vf], `${c.key} second run`).toEqual([0, 1234]);
      }
      const loose = await pool.query(`select borne_by, charged_micros::int as ch, viralfarm_micros::int as vf from cost_log where operation_key is null order by borne_by`);
      expect(loose.rows).toEqual([{ borne_by: 'cap', ch: 777, vf: 0 }, { borne_by: 'viralfarm', ch: 0, vf: 888 }]);
      // the fill switched the append-only trigger off only inside the migration
      const trg = await pool.query(`select tgenabled from pg_trigger where tgname = 'cost_log_no_update_or_delete'`);
      expect(trg.rows[0].tgenabled).toBe('O');
    } finally {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    }
  });
});
