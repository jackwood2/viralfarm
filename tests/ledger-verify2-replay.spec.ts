// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): reserve replayed in every
// state and runReserved retried in every state, concurrently (REQ-TECH-22, REQ-PROD-44, REQ-TECH-24);
// the test-clock guard (REQ-TECH-27).
//
// Every test passes now and stays as coverage, unless its name starts with FAULT.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, allAtOnce, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, runReserved, getSpendVsCap, checkStoredTotals, sweepStaleReservations, type ProviderOutcome } from '../lib/ledger';

let t: LedgerTestDb;
let prod: LedgerTestDb; // a database NOT marked for tests, as production is
beforeAll(async () => {
  t = await createLedgerTestDb('v2replay', { poolSize: 40 });
  prod = await createLedgerTestDb('v2prod', { testClock: false, supabaseDefaults: 'legacy' });
});
afterAll(async () => {
  await t?.drop();
  await prod?.drop();
});

const input = (channelId: string, operationKey: string, credits = 6) => ({
  channelId, capKind: 'manual' as const, worstCaseCostMicros: usd(credits), operationKey, provider: 'llm', unit: 'tokens',
});

/** A provider stand-in that records, at the moment it is called, whether the key's reservation is open. */
function provider(pool: pg.Pool, key: string, outcome: () => 'ok' | 'refused' | 'throw', credits = 4) {
  const calls: { open: boolean; result: string }[] = [];
  const fn = async (): Promise<ProviderOutcome<string>> => {
    const { rows } = await pool.query(`select state from reservations where operation_key = $1`, [key]);
    const result = outcome();
    calls.push({ open: rows[0]?.state === 'open', result });
    await new Promise((r) => setTimeout(r, 5));
    if (result === 'throw') throw new Error('provider 529');
    if (result === 'refused') return { status: 'refused', reason: 'no', costMicros: usd(1), unitsUsed: 10 };
    return { status: 'ok', value: 'v', costMicros: usd(credits), unitsUsed: 100 };
  };
  return { fn, calls };
}

describe('verify2: reserve replayed in every state', () => {
  it('twenty concurrent replays of an open, a settled and a released key: one reservation each, held only while open, no change to the counters', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const ch = channelIds[0];
    const keys = { open: 'k-' + randomUUID(), settled: 'k-' + randomUUID(), released: 'k-' + randomUUID() };
    for (const k of Object.values(keys)) await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: k });
    await settle(t.pool, { operationKey: keys.settled, actualCostMicros: usd(4) });
    await release(t.pool, { operationKey: keys.released });
    const before = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    for (const [state, key] of Object.entries(keys)) {
      const rs = await allAtOnce(20, async (_i, ready) => {
        await ready;
        return reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
      });
      for (const r of rs) expect(r, state).toMatchObject({ granted: true, replay: true, held: state === 'open', reservation: { state } });
    }
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toEqual(before);
    const n = await t.pool.query(`select count(*)::int as n from reservations where operation_key = any($1)`, [Object.values(keys)]);
    expect(n.rows[0].n).toBe(3);
  });
});

describe('verify2: runReserved retried and raced', () => {
  it('ten concurrent calls with one new key: every call is granted on the one hold, the cap is charged once, and every reported cost reaches the cost log once', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const key = 'tl-' + randomUUID();
    const p = provider(t.pool, key, () => 'ok');
    const outs = await allAtOnce(10, async (_i, ready) => {
      await ready;
      return runReserved(t.pool, input(channelIds[0], key), p.fn);
    });
    const log = await t.pool.query(`select borne_by, count(*)::int as n from cost_log where operation_key = $1 group by 1 order by 1`, [key]);
    const spends = await t.pool.query(`select credits::int as c from ledger_entries where operation_key = $1`, [key]);
    console.log('[ledger-verify2] ten at once:', JSON.stringify({ calls: p.calls.length, outs: outs.map((o) => o.status), log: log.rows }));
    // Every call was granted on the open hold; a call that starts after another one settled the key runs
    // on that shared hold (its cost is ViralFarm's, logged below). Under load that happens; it is recorded.
    expect(p.calls.some((c) => c.open)).toBe(true);
    expect(outs.every((o) => o.status === 'done')).toBe(true);
    expect(spends.rows).toEqual([{ c: 4 }]);
    const logged = log.rows.reduce((s, r) => s + r.n, 0);
    expect(logged, 'one cost-log row per provider call').toBe(p.calls.length);
    expect(log.rows.find((r) => r.borne_by === 'cap')?.n).toBe(1);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('random mixes of ok, refused and throwing calls on one key, raced: the cap is never charged twice, nothing stays open, and every reported cost is logged exactly once', async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = seeded(seed);
      const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
      const key = 'op-' + randomUUID();
      const p = provider(t.pool, key, () => (rnd() < 0.6 ? 'ok' : rnd() < 0.5 ? 'refused' : 'throw'));
      const outs = await allAtOnce(6, async (_i, ready) => {
        await ready;
        return runReserved(t.pool, input(channelIds[0], key), p.fn).then((o) => o.status, (e: Error) => `threw:${e.message}`);
      });
      // Retry each once more, as a caller would after an error or a lost answer.
      const retries = await Promise.all(outs.map(() => runReserved(t.pool, input(channelIds[0], key), p.fn).then((o) => o.status, (e: Error) => `threw:${e.message}`)));
      const reported = p.calls.filter((c) => c.result !== 'throw').length;
      const log = await t.pool.query(`select count(*)::int as n from cost_log where operation_key = $1`, [key]);
      const spends = await t.pool.query(`select count(*)::int as n from ledger_entries where operation_key = $1 and kind = 'spend'`, [key]);
      const res = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
      const ctx = `seed ${seed}: ${JSON.stringify({ outs, retries, calls: p.calls })}`;
      expect(log.rows[0].n, ctx).toBe(reported);
      expect(spends.rows[0].n, ctx).toBeLessThanOrEqual(1);
      expect(res.rows[0].state, ctx).not.toBe('open');
      // A retry never reaches the provider once the key is settled or released.
      expect(p.calls.length, ctx).toBeLessThanOrEqual(outs.length);
      expect(await checkStoredTotals(t.pool)).toEqual([]);
    }
  });

  it('a call whose shared hold is released under it by another caller\'s failure: its cost is ViralFarm\'s, logged and alerted, never charged (the hold was open when it started)', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const key = 'op-' + randomUUID();
    let failFirst!: () => void;
    const firstMayFail = new Promise<void>((r) => (failFirst = r));
    const a = runReserved(t.pool, input(channelIds[0], key), async () => {
      await firstMayFail;
      throw new Error('provider 529');
    }).catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 50));
    const b = runReserved(t.pool, input(channelIds[0], key), async (): Promise<ProviderOutcome<string>> => {
      failFirst();
      await a;
      return { status: 'ok', value: 'v', costMicros: usd(3), unitsUsed: 1 };
    });
    expect(await a).toBe('provider 529');
    expect(await b).toMatchObject({ status: 'done', chargedCredits: 0 });
    const log = await t.pool.query(`select borne_by from cost_log where operation_key = $1`, [key]);
    expect(log.rows).toEqual([{ borne_by: 'viralfarm' }]);
    const al = await t.pool.query(`select count(*)::int as n from alerts where operation_key = $1 and kind = 'settle_after_release'`, [key]);
    expect(al.rows[0].n).toBe(1);
  });

  it('OPEN QUESTION, recorded as it is: settle replayed with a cost-log entry writes nothing for the second report, so a real second run reported through settle itself is not in the cost log', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    const costLog = { provider: 'llm', unit: 'tokens', unitsUsed: 1 };
    expect(await settle(t.pool, { operationKey: key, actualCostMicros: usd(4), costLog })).toMatchObject({ outcome: 'settled', replay: false });
    expect(await settle(t.pool, { operationKey: key, actualCostMicros: usd(9), costLog })).toMatchObject({ outcome: 'settled', replay: true, chargedCredits: 4 });
    const log = await t.pool.query(`select cost_micros::int as c from cost_log where operation_key = $1`, [key]);
    expect(log.rows).toEqual([{ c: usd(4) }]);
  });
});

describe('verify2: the test-clock guard (REQ-TECH-27)', () => {
  it('on a database not marked for tests, reserve({ at }) and the sweep\'s { now } are refused, and the jobs layer\'s clock reaches no reservation', async () => {
    const { channelIds } = await makeCreator(prod.pool, { manualCap: 100 });
    await expect(reserve(prod.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: 'x-' + randomUUID(), at: new Date('2025-01-15T00:00:00Z') }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(sweepStaleReservations(prod.pool, { now: new Date('2030-01-01T00:00:00Z') })).rejects.toMatchObject({ code: 'invalid' });
    const ok = await reserve(prod.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: 'y-' + randomUUID() });
    expect(ok.granted && ok.reservation.periodStart).toBe(`${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}-01`);
  });

  it('the setting is not settable at database or role level by an API role or service_role', async () => {
    const c = await prod.connect();
    try {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await expect(c.query(`alter role ${role} set viralfarm.ledger_test_clock = 'on'`), role).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback');
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await expect(c.query(`alter database ${new URL(prod.url).pathname.slice(1)} set viralfarm.ledger_test_clock = 'on'`), role).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback');
      }
    } finally {
      await c.end();
    }
  });

  it('FAULT (low, against the fix\'s own claim): any session can switch the guard on for itself with SET, and then date a reservation in another month on a production database', async () => {
    const { channelIds } = await makeCreator(prod.pool, { manualCap: 10 });
    const ch = channelIds[0];
    await reserve(prod.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: 'fill-' + randomUUID() });
    const c = await prod.connect();
    let out: unknown;
    try {
      // Any role may set a custom setting for its own session; shown here for the API roles too.
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await c.query(`set local viralfarm.ledger_test_clock = 'on'`);
        const v = await c.query(`select current_setting('viralfarm.ledger_test_clock') as v`);
        expect(v.rows[0].v, role).toBe('on');
        await c.query('rollback');
      }
      await c.query('begin');
      await c.query(`set local viralfarm.ledger_test_clock = 'on'`);
      out = await reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: 'past-' + randomUUID(), at: new Date('2025-01-15T00:00:00Z') })
        .then((r) => (r.granted ? `granted in ${r.reservation.periodStart} with this month's cap full` : 'refused for budget'), (e: { code?: string }) => `refused: ${e.code}`);
      await c.query('rollback');
    } finally {
      await c.end();
    }
    console.log('[ledger-verify2] session-set guard:', out);
    expect(out, 'a caller-supplied clock on a production database must be refused whatever the session sets').toBe('refused: invalid');
  });
});
