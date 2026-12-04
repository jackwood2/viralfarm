// REQ-TECH-17: a ledger entry holds the cap record, creator and channel, job and stage (empty outside
// a job), the operation key, the kind, whole credits, the provider cost in millionths of a dollar, the
// budget period and when it was written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, currentPeriod, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech17')));
afterAll(async () => t?.drop());

describe('REQ-TECH-17 what a ledger entry holds', () => {
  it('a settled stage entry carries every listed field', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: 1_234_567, jobId, stage: 'voice' });
    if (!r.granted) throw new Error('refused');
    const before = new Date();
    const s = await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: 987_654 });
    if (s.outcome !== 'settled') throw new Error('not settled');

    const { rows } = await t.pool.query(
      `select e.cap_id, e.creator_id, e.channel_id, e.job_id, e.stage, e.operation_key, e.kind, e.credits,
              e.provider_cost_micros, e.period_start::text as period_start, e.created_at, c.kind as cap_kind
         from ledger_entries e join budget_caps c on c.id = e.cap_id where e.id = $1`,
      [s.entry.id],
    );
    const e = rows[0];
    expect(e.cap_kind).toBe('manual');
    expect(e.cap_id).toBe(r.reservation.capId);
    expect(e.creator_id).toBe(creatorId);
    expect(e.channel_id).toBe(channelIds[0]);
    expect(e.job_id).toBe(jobId);
    expect(e.stage).toBe('voice');
    expect(e.operation_key).toBe(r.reservation.operationKey);
    expect(e.kind).toBe('spend');
    expect(e.credits).toBe('99'); // 987,654 micros = $0.987654 -> 99 credits, rounded up
    expect(e.provider_cost_micros).toBe('987654');
    expect(e.period_start).toBe(currentPeriod());
    expect(e.created_at).toBeInstanceOf(Date);
    expect(Math.abs(e.created_at.getTime() - before.getTime())).toBeLessThan(60_000);

    // The library's view of the same entry agrees.
    expect(s.entry).toMatchObject({
      capId: e.cap_id, creatorId, channelId: channelIds[0], jobId, stage: 'voice', kind: 'spend',
      credits: 99, providerCostMicros: 987_654, periodStart: currentPeriod(),
    });
  });

  it('an operation outside a job leaves job and stage empty', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const key = 'timeline-' + randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: 50_000, operationKey: key });
    expect(r.granted).toBe(true);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: 20_000 });
    if (s.outcome !== 'settled') throw new Error('not settled');
    expect(s.entry.jobId).toBeNull();
    expect(s.entry.stage).toBeNull();
    expect(s.entry.operationKey).toBe(key);
    expect(s.entry.credits).toBe(2);
  });

  it('credits and provider cost are stored as whole-number columns', async () => {
    const { rows } = await t.pool.query(
      `select column_name, data_type from information_schema.columns
        where table_name = 'ledger_entries' and column_name in ('credits', 'provider_cost_micros') order by 1`,
    );
    expect(rows).toEqual([
      { column_name: 'credits', data_type: 'bigint' },
      { column_name: 'provider_cost_micros', data_type: 'bigint' },
    ]);
  });
});
