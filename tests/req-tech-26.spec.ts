// REQ-TECH-26: no reservation stays open forever. Released when its job ends; one still open after
// RESERVATION_MAX_AGE is released and its job failed; one outside a job is released if not settled
// within OPERATION_TIMEOUT. A crashed worker alone releases nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, sweepStaleReservations, getSpendVsCap, loadLedgerConfig } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech26')));
afterAll(async () => t?.drop());

const cfg = ledgerTestConfig({ reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });
const later = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);

describe('REQ-TECH-26 no reservation stays open forever', () => {
  it('the two ages are config constants read from the environment', () => {
    const c = loadLedgerConfig({ RESERVATION_MAX_AGE: '7200', OPERATION_TIMEOUT: '90' });
    expect(c.reservationMaxAgeSeconds).toBe(7200);
    expect(c.operationTimeoutSeconds).toBe(90);
    expect(() => loadLedgerConfig({ RESERVATION_MAX_AGE: 'soon' })).toThrow();
  });

  it('a crashed worker alone releases nothing; past RESERVATION_MAX_AGE the reservation is released and its job failed', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const ch = channelIds[0];
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);

    // A worker settles the first stage, reserves the second, then dies.
    const worker = await t.connect();
    await worker.query('begin');
    const first = await reserve(worker, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), jobId, stage: 'timeline', at: opened });
    if (!first.granted) throw new Error('refused');
    await settle(worker, { operationKey: first.reservation.operationKey, actualCostMicros: usd(4) });
    const second = await reserve(worker, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(60), jobId, stage: 'scene_code', at: opened });
    await worker.query('commit');
    if (!second.granted) throw new Error('refused');
    await t.pool.query('select pg_terminate_backend($1)', [(worker as unknown as { processID: number }).processID]);
    await worker.end().catch(() => {});

    const failed: string[] = [];
    const onJobFailed = async (_tx: unknown, id: string) => {
      failed.push(id);
    };

    // The worker is gone, but the job is alive and may resume: nothing is released.
    const early = await sweepStaleReservations(t.pool, { now: later(opened, 3599), onJobFailed }, cfg);
    expect(early).toEqual({ failedJobs: [], releasedOperations: [] });
    expect(failed).toEqual([]);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 4, reservedCredits: 60 });

    // Past the backstop: released, the job failed (its spend offset, REQ-TECH-25), the hook told, an alert written.
    const late = await sweepStaleReservations(t.pool, { now: later(opened, 3601), onJobFailed }, cfg);
    expect(late.failedJobs).toEqual([jobId]);
    expect(failed).toEqual([jobId]);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
    const { rows } = await t.pool.query(`select state from reservations where job_id = $1 order by id`, [jobId]);
    expect(rows.map((r) => r.state)).toEqual(['settled', 'released']);
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [jobId]);
    expect(alerts.rows).toEqual([{ kind: 'reservation_max_age' }]);

    // Sweeping again finds nothing.
    expect(await sweepStaleReservations(t.pool, { now: later(opened, 7200), onJobFailed }, cfg)).toEqual({ failedJobs: [], releasedOperations: [] });
  });

  it('if failing the job throws, nothing is released for it', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice', at: opened });
    await expect(
      sweepStaleReservations(t.pool, { now: later(opened, 4000), onJobFailed: async () => { throw new Error('jobs table unavailable'); } }, cfg),
    ).rejects.toThrow(/jobs table unavailable/);
    const { rows } = await t.pool.query(`select state from reservations where job_id = $1`, [jobId]);
    expect(rows[0].state).toBe('open');
    await sweepStaleReservations(t.pool, { now: later(opened, 4000) }, cfg); // clean up for the other tests
  });

  it('an operation outside a job is released after OPERATION_TIMEOUT, not before', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const key = 'timeline-' + randomUUID();
    const opened = new Date(Date.now() - 1000);
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: key, at: opened });
    expect((await sweepStaleReservations(t.pool, { now: later(opened, 299) }, cfg)).releasedOperations).toEqual([]);
    expect((await sweepStaleReservations(t.pool, { now: later(opened, 301) }, cfg)).releasedOperations).toEqual([key]);
    const { rows } = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
    expect(rows[0].state).toBe('released');
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.reservedCredits).toBe(0);
  });

  it('a job reaching an end state releases its open reservations', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'check' });
    await endJob(t.pool, { jobId, endState: 'done' });
    const { rows } = await t.pool.query(`select state from reservations where job_id = $1`, [jobId]);
    expect(rows[0].state).toBe('released');
  });
});
