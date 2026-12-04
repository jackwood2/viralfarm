// REQ-TECH-25: when a job fails for good or is refused, one transaction releases every open
// reservation of the job and writes a release entry offsetting every spend entry of the job; after
// it the job contributes zero to the cap's recorded spend.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech25')));
afterAll(async () => t?.drop());

async function jobWithTwoSettledAndOneOpen(ch: string) {
  const jobId = randomUUID();
  for (const [stage, cost] of [['timeline', usd(3)], ['scene_code', usd(40)]] as const) {
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(50), jobId, stage });
    if (!r.granted) throw new Error('refused');
    await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: cost });
  }
  const open = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), jobId, stage: 'voice' });
  if (!open.granted) throw new Error('refused');
  return jobId;
}

describe('REQ-TECH-25 failing or refusing a job takes back everything it recorded', () => {
  for (const endState of ['failed', 'refused'] as const) {
    it(`${endState}: two settled stages and one open reservation -> the job contributes zero; history kept`, async () => {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
      const ch = channelIds[0];
      // Another job on the same cap, which must be unaffected.
      const other = randomUUID();
      const o = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), jobId: other, stage: 'timeline' });
      if (!o.granted) throw new Error('refused');
      await settle(t.pool, { operationKey: o.reservation.operationKey, actualCostMicros: usd(7) });

      const jobId = await jobWithTwoSettledAndOneOpen(ch);
      expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 50, reservedCredits: 20 });

      const res = await endJob(t.pool, { jobId, endState });
      expect(res).toEqual({ releasedReservations: 1, offsetEntries: 2 });
      expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 7, reservedCredits: 0, remainingCredits: 493 });

      const sum = await t.pool.query(`select coalesce(sum(credits), 0)::int as s from ledger_entries where job_id = $1`, [jobId]);
      expect(sum.rows[0].s).toBe(0);
      const kinds = await t.pool.query(
        `select stage, kind, credits::int from ledger_entries where job_id = $1 order by id`,
        [jobId],
      );
      expect(kinds.rows).toEqual([
        { stage: 'timeline', kind: 'spend', credits: 3 },
        { stage: 'scene_code', kind: 'spend', credits: 40 },
        { stage: 'timeline', kind: 'release', credits: -3 },
        { stage: 'scene_code', kind: 'release', credits: -40 },
      ]);
      const states = await t.pool.query(`select stage, state from reservations where job_id = $1 order by id`, [jobId]);
      expect(states.rows.map((r) => r.state)).toEqual(['settled', 'settled', 'released']);

      // Running it again changes nothing.
      expect(await endJob(t.pool, { jobId, endState })).toEqual({ releasedReservations: 0, offsetEntries: 0 });
      const again = await t.pool.query(`select count(*)::int as n from ledger_entries where job_id = $1`, [jobId]);
      expect(again.rows[0].n).toBe(4);
      expect(await checkStoredTotals(t.pool)).toEqual([]);
    });
  }

  it('it is one transaction: rolled back by its caller, nothing is released or offset', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = await jobWithTwoSettledAndOneOpen(channelIds[0]);
    const c = await t.connect();
    try {
      await c.query('begin');
      await endJob(c, { jobId, endState: 'failed' });
      await c.query('rollback');
    } finally {
      await c.end();
    }
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 43, reservedCredits: 20 });
  });

  it('a job that ends done releases its open reservations but keeps its spend', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = await jobWithTwoSettledAndOneOpen(channelIds[0]);
    expect(await endJob(t.pool, { jobId, endState: 'done' })).toEqual({ releasedReservations: 1, offsetEntries: 0 });
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 43, reservedCredits: 0 });
  });

  it('a settle racing a refusal: the stage is either never charged or charged and then offset', async () => {
    for (let round = 0; round < 20; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
      const jobId = randomUUID();
      const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), jobId, stage: 'render' });
      if (!r.granted) throw new Error('refused');
      await Promise.all([
        settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(25) }),
        endJob(t.pool, { jobId, endState: 'refused' }),
      ]);
      const m = (await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual;
      expect(m).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
