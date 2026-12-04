// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-22, 25, 26, REQ-PROD-51.
// One operation key used at once from many connections, each in its own transaction that stays open a
// moment: for reserve, for settle, and for settle racing the job's end and the backstop sweep.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, endJob, sweepStaleReservations, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
let clients: pg.Client[] = [];
beforeAll(async () => {
  t = await createLedgerTestDb('vsamekey', { poolSize: 30 });
  for (let i = 0; i < 20; i++) clients.push(await t.connect());
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end()));
  clients = [];
  await t?.drop();
});

const cfg = ledgerTestConfig({ reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });

/** Runs fn on n separate connections at once, each inside BEGIN ... (a short sleep) ... COMMIT. */
async function inParallelTx<T>(n: number, fn: (c: pg.Client, i: number) => Promise<T>): Promise<(T | Error)[]> {
  return allAtOnce(n, async (i, ready) => {
    const c = clients[i];
    await c.query('begin');
    await ready;
    try {
      const r = await fn(c, i);
      await c.query('select pg_sleep(0.005)');
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback');
      return e as Error;
    }
  });
}

describe('verify: one operation key from many connections at once', () => {
  it('reserve: 20 transactions with one stage key, 15 rounds — one reservation, every caller gets it', async () => {
    for (let round = 0; round < 15; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const jobId = randomUUID();
      const res = await inParallelTx(20, (c) => reserve(c, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(70), jobId, stage: 'voice' }));
      const errors = res.filter((r) => r instanceof Error);
      expect(errors).toEqual([]);
      const ids = new Set(res.map((r) => (r as { granted: boolean; reservation: { id: number } }).reservation.id));
      expect(ids.size).toBe(1);
      expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.reservedCredits).toBe(70);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('settle: 20 transactions settling one key with different costs, 15 rounds — one spend entry', async () => {
    for (let round = 0; round < 15; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(50), operationKey: key });
      const res = await inParallelTx(20, (c, i) => settle(c, { operationKey: key, actualCostMicros: usd(10 + i) }));
      expect(res.filter((r) => r instanceof Error)).toEqual([]);
      const firsts = res.filter((r) => (r as { replay?: boolean }).replay === false);
      expect(firsts).toHaveLength(1);
      const { rows } = await t.pool.query(`select count(*)::int as n, sum(credits)::int as c from ledger_entries where operation_key = $1`, [key]);
      expect(rows[0].n).toBe(1);
      expect(rows[0].c).toBe((firsts[0] as { chargedCredits: number }).chargedCredits);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('settle racing endJob(failed), endJob(refused) and the sweep on one job, 40 rounds — the job ends at zero', async () => {
    for (let round = 0; round < 40; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
      const ch = channelIds[0];
      const jobId = randomUUID();
      const opened = new Date(Date.now() - 2 * 3600_000); // stale, so the sweep acts on it
      const a = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), jobId, stage: 'timeline' });
      if (!a.granted) throw new Error('refused');
      await settle(t.pool, { operationKey: a.reservation.operationKey, actualCostMicros: usd(5) });
      const b = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(40), jobId, stage: 'render', at: opened });
      if (!b.granted) throw new Error('refused');
      const key = b.reservation.operationKey;

      const res = await allAtOnce(6, async (i, ready) => {
        await ready;
        if (i < 3) return settle(t.pool, { operationKey: key, actualCostMicros: usd(30) });
        if (i === 3) return endJob(t.pool, { jobId, endState: 'failed' });
        if (i === 4) return endJob(t.pool, { jobId, endState: 'refused' });
        return sweepStaleReservations(t.pool, {}, cfg);
      });
      expect(res).toHaveLength(6);
      const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
      expect(m, `round ${round}`).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
      const spends = await t.pool.query(`select count(*)::int as n from ledger_entries where operation_key = $1 and kind = 'spend'`, [key]);
      expect(spends.rows[0].n).toBeLessThanOrEqual(1);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('settle racing release on one operation outside a job, 40 rounds — either charged once or not at all', async () => {
    for (let round = 0; round < 40; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(40), operationKey: key });
      const res = await inParallelTx<unknown>(6, (c, i) => (i % 2 ? release(c, { operationKey: key }) : settle(c, { operationKey: key, actualCostMicros: usd(25) })));
      expect(res.filter((r) => r instanceof Error)).toEqual([]);
      const m = (await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual;
      expect([0, 25]).toContain(m.spentCredits);
      expect(m.reservedCredits).toBe(0);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('endJob(failed) from 10 connections at once on a job with no open reservation, 20 rounds: each spend offset once', async () => {
    for (let round = 0; round < 20; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
      const ch = channelIds[0];
      const jobId = randomUUID();
      for (const stage of ['timeline', 'scene_code', 'voice']) {
        const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId, stage });
        if (!r.granted) throw new Error('refused');
        await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(10) });
      }
      const res = await inParallelTx(10, (c, i) => endJob(c, { jobId, endState: i % 2 ? 'failed' : 'refused' }));
      expect(res.filter((r) => r instanceof Error).map((e) => (e as Error).message)).toEqual([]);
      const { rows } = await t.pool.query(`select kind, count(*)::int as n, sum(credits)::int as c from ledger_entries where job_id = $1 group by kind order by kind`, [jobId]);
      expect(rows).toEqual([{ kind: 'release', n: 3, c: -30 }, { kind: 'spend', n: 3, c: 30 }]);
      expect((await getSpendVsCap(t.pool, { channelId: ch })).manual.spentCredits).toBe(0);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
