// REQ-TECH-23: a stage's reservation belongs to the job and stage, not to a worker or an attempt; it
// stays open across the stage's attempts, only the attempt that finishes the stage is settled against
// it, and a failed or abandoned attempt's cost never reaches the ledger.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, logProviderCost, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech23')));
afterAll(async () => t?.drop());

describe('REQ-TECH-23 a reservation per job and stage, across attempts', () => {
  it('a stage that fails twice and succeeds on the third attempt leaves one spend entry, for the third attempt', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 200 });
    const ch = channelIds[0];
    const jobId = randomUUID();
    const stage = 'scene_code';
    const costs = [usd(70) + 1, usd(64), usd(41) + 7]; // attempts 1, 2, 3

    let reservationId: number | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Each attempt runs on its own worker connection, as a fresh worker would after a crash, and
      // does its ledger work inside its own transactions (as the jobs code will).
      const worker = await t.connect();
      try {
        await worker.query('begin');
        const r = await reserve(worker, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(100), jobId, stage });
        await worker.query('commit');
        if (!r.granted) throw new Error('refused');
        reservationId ??= r.reservation.id;
        expect(r.reservation.id).toBe(reservationId); // the same reservation every attempt
        expect(r.reservation.state).toBe('open');
        expect(r.replay).toBe(attempt > 1);

        if (attempt === 1) {
          // Attempt 1 fails and reports it: its cost is ViralFarm's and goes only to the cost log.
          await logProviderCost(worker, {
            jobId, stage, attempt, operationKey: r.reservation.operationKey,
            provider: 'stand-in-llm', unit: 'tokens', unitsUsed: 1000, costMicros: costs[0], borneBy: 'viralfarm',
          });
        } else if (attempt === 2) {
          // Attempt 2's worker crashes mid-call: the connection dies without settling or releasing.
          // (Its cost is still logged as ViralFarm's, as the jobs code will on seeing the lease run out.)
          await logProviderCost(t.pool, {
            jobId, stage, attempt, operationKey: r.reservation.operationKey,
            provider: 'stand-in-llm', unit: 'tokens', unitsUsed: 2000, costMicros: costs[1], borneBy: 'viralfarm',
          });
          await t.pool.query('select pg_terminate_backend($1)', [(worker as unknown as { processID: number }).processID]);
        } else {
          await worker.query('begin');
          const s = await settle(worker, {
            operationKey: r.reservation.operationKey, actualCostMicros: costs[2],
            costLog: { attempt, provider: 'stand-in-llm', unit: 'tokens', unitsUsed: 3000 },
          });
          await worker.query('commit');
          expect(s.outcome).toBe('settled');
        }
      } finally {
        await worker.end().catch(() => {});
      }
      if (attempt < 3) {
        const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
        expect(m).toMatchObject({ spentCredits: 0, reservedCredits: 100 }); // still held for the next attempt
      }
    }

    const { rows } = await t.pool.query(
      `select kind, credits::int, provider_cost_micros::int as cost from ledger_entries where job_id = $1`,
      [jobId],
    );
    expect(rows).toEqual([{ kind: 'spend', credits: 42, cost: costs[2] }]);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 42, reservedCredits: 0 });
    const log = await t.pool.query(
      `select attempt, borne_by, cost_micros::int as cost from cost_log where job_id = $1 order by attempt`,
      [jobId],
    );
    expect(log.rows).toEqual([
      { attempt: 1, borne_by: 'viralfarm', cost: costs[0] },
      { attempt: 2, borne_by: 'viralfarm', cost: costs[1] },
      { attempt: 3, borne_by: 'cap', cost: costs[2] },
    ]);
  });

  it('the stage key is the job and stage, so a stage can hold only one reservation', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 200 });
    const jobId = randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice' });
    await expect(
      reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice', operationKey: 'other-key' }),
    ).rejects.toThrow();
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1`, [jobId]);
    expect(rows[0].n).toBe(1);
  });
});
