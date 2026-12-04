// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-19, 21, 25, 28: the connection
// is killed in the middle of a ledger call, after some of its statements have run. Nothing may be
// left half-done, and the call can then be made again.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, setCap, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('vcrash')));
afterAll(async () => t?.drop());

const cfg = ledgerTestConfig({ planMonthlyCredits: 1000, freeTierCredits: 1000 });

/** Makes `client` die (its server process terminated) right after a statement matching `after` returns. */
function killAfter(client: pg.ClientBase, after: RegExp) {
  const original = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
    const r = await original(...args);
    if (!fired && typeof args[0] === 'string' && after.test(args[0])) {
      fired = true;
      const pid = (client as unknown as { processID: number }).processID;
      await t.pool.query('select pg_terminate_backend($1)', [pid]);
      await new Promise((res) => setTimeout(res, 50));
    }
    return r;
  };
}

/** A pool whose next checked-out connection dies after a statement matching `after`. */
function dyingPool(after: RegExp): pg.Pool {
  const p = new pg.Pool({ connectionString: t.url, max: 2 });
  p.on('error', () => {});
  const connect = p.connect.bind(p) as () => Promise<pg.PoolClient>;
  (p as unknown as { connect: unknown }).connect = async () => {
    const c = await connect();
    c.on('error', () => {});
    killAfter(c, after);
    return c;
  };
  return p;
}

async function settledState(key: string) {
  const r = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
  const e = await t.pool.query(`select count(*)::int as n from ledger_entries where operation_key like $1 || '%'`, [key]);
  return { state: r.rows[0]?.state, entries: e.rows[0].n };
}

describe('verify: a connection killed in the middle of a ledger call', () => {
  it('settle in the caller\'s transaction, killed after the spend entry is written: nothing stays; settling again works', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    const c = await t.connect();
    await c.query('begin');
    killAfter(c, /^\s*insert into ledger_entries/);
    await expect(settle(c, { operationKey: key, actualCostMicros: usd(20) })).rejects.toThrow();
    await c.end().catch(() => {});
    expect(await settledState(key)).toEqual({ state: 'open', entries: 0 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
    expect((await settle(t.pool, { operationKey: key, actualCostMicros: usd(20) })).outcome).toBe('settled');
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 20, reservedCredits: 0 });
  });

  it('settle through a pool, killed after the counters move but before the reservation is marked settled', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    const p = dyingPool(/update cap_periods set reserved_credits = reserved_credits - \$3, spent_credits/);
    await expect(settle(p, { operationKey: key, actualCostMicros: usd(20) })).rejects.toThrow();
    await p.end().catch(() => {});
    expect(await settledState(key)).toEqual({ state: 'open', entries: 0 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('reserve through a pool, killed after the counter is raised but before the reservation row exists', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    const p = dyingPool(/update cap_periods set reserved_credits = reserved_credits \+ \$3/);
    await expect(reserve(p, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key })).rejects.toThrow();
    await p.end().catch(() => {});
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ reservedCredits: 0, remainingCredits: 100 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
    const again = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    expect(again.granted && again.replay).toBe(false);
  });

  it('endJob(failed) through a pool, killed after its reservations are released but before the spend is offset', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 200 });
    const ch = channelIds[0];
    const jobId = randomUUID();
    const a = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId, stage: 'timeline' });
    if (!a.granted) throw new Error('refused');
    await settle(t.pool, { operationKey: a.reservation.operationKey, actualCostMicros: usd(10) });
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(40), jobId, stage: 'voice' });
    const p = dyingPool(/update cap_periods set reserved_credits = reserved_credits \+ \$3/);
    await expect(endJob(p, { jobId, endState: 'failed' })).rejects.toThrow();
    await p.end().catch(() => {});
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 10, reservedCredits: 40 });
    const states = await t.pool.query(`select state from reservations where job_id = $1 order by id`, [jobId]);
    expect(states.rows.map((r) => r.state)).toEqual(['settled', 'open']);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
    expect(await endJob(t.pool, { jobId, endState: 'failed' })).toEqual({ releasedReservations: 1, offsetEntries: 1 });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
  });

  it('setCap through a pool, killed after the cap row is updated: the cap is as before', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const p = dyingPool(/update budget_caps set cap_credits/);
    await expect(setCap(p, { channelId: channelIds[0], kind: 'manual', credits: 300 }, cfg)).rejects.toThrow();
    await p.end().catch(() => {});
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.capCredits).toBe(100);
  });
});
