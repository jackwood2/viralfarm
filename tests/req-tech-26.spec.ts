// REQ-TECH-26: no reservation stays open forever. Released when its job ends; one still open after
// RESERVATION_MAX_AGE is released and its job failed; one outside a job is released if not settled
// within OPERATION_TIMEOUT. A crashed worker alone releases nothing. The backstop never undoes a job
// that has finished, and a fault in releasing one job does not stop the others being released.
//
// Whether a job may be failed is the jobs layer's decision: the sweep's onJobFailed hook stands in for
// it here. The hook runs first; the ledger then re-checks under lock before writing anything.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, sweepStaleReservations, getSpendVsCap, loadLedgerConfig, type Tx } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech26')));
afterAll(async () => t?.drop());

const cfg = ledgerTestConfig({ reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });
const later = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);
const states = async (jobId: string) =>
  (await t.pool.query(`select state from reservations where job_id = $1 order by id`, [jobId])).rows.map((r) => r.state);

/** A stand-in for the jobs layer's hook: records the jobs it was asked about and agrees to fail them. */
function agreeingHook() {
  const asked: string[] = [];
  return { asked, onJobFailed: async (_tx: Tx, id: string) => void asked.push(id) };
}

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

    const hook = agreeingHook();
    // The worker is gone, but the job is alive and may resume: nothing is released, the hook not asked.
    const early = await sweepStaleReservations(t.pool, { now: later(opened, 3599), onJobFailed: hook.onJobFailed }, cfg);
    expect(early).toEqual({ failedJobs: [], skippedJobs: [], errors: [], releasedOperations: [] });
    expect(hook.asked).toEqual([]);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 4, reservedCredits: 60 });

    // Past the backstop: the hook confirms, then released, spend offset (REQ-TECH-25), alert written.
    const late = await sweepStaleReservations(t.pool, { now: later(opened, 3601), onJobFailed: hook.onJobFailed }, cfg);
    expect(late).toEqual({ failedJobs: [jobId], skippedJobs: [], errors: [], releasedOperations: [] });
    expect(hook.asked).toEqual([jobId]);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
    expect(await states(jobId)).toEqual(['settled', 'released']);
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [jobId]);
    expect(alerts.rows).toEqual([{ kind: 'reservation_max_age' }]);

    // Sweeping again finds nothing.
    expect((await sweepStaleReservations(t.pool, { now: later(opened, 7200), onJobFailed: hook.onJobFailed }, cfg)).failedJobs).toEqual([]);
  });

  it('the hook runs before the ledger writes anything for the job, inside the same transaction', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'timeline', at: opened });
    if (!r.granted) throw new Error('refused');
    await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(3) });
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice', at: opened });
    let seenByHook: unknown;
    const out = await sweepStaleReservations(
      t.pool,
      {
        now: later(opened, 4000),
        onJobFailed: async (tx, id) => {
          const q = await tx.query(
            `select (select count(*) from ledger_entries where job_id = $1 and kind = 'release')::int as releases,
                    (select count(*) from reservations where job_id = $1 and state = 'open')::int as open`,
            [id],
          );
          seenByHook = q.rows[0];
        },
      },
      cfg,
    );
    expect(out.failedJobs).toEqual([jobId]);
    expect(seenByHook).toEqual({ releases: 0, open: 1 });
  });

  it('a hook that declines leaves the job untouched', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice', at: opened });
    const out = await sweepStaleReservations(t.pool, { now: later(opened, 4000), onJobFailed: async () => false }, cfg);
    expect(out.skippedJobs).toEqual([{ jobId, reason: 'declined' }]);
    expect(await states(jobId)).toEqual(['open']);
    await endJob(t.pool, { jobId, endState: 'done' }); // tidy for the later tests
  });

  it("without the jobs layer's hook no job is failed or refunded: stale jobs are only reported", async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'timeline', at: opened });
    if (!r.granted) throw new Error('refused');
    await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(3) });
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice', at: opened });
    const out = await sweepStaleReservations(t.pool, { now: later(opened, 4000) }, cfg);
    expect(out.skippedJobs).toEqual([{ jobId, reason: 'no_hook' }]);
    expect(await states(jobId)).toEqual(['settled', 'open']);
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.spentCredits).toBe(3);
    await endJob(t.pool, { jobId, endState: 'done' });
  });

  it("a job whose stage settles while the hook runs is not failed, and the hook's own writes are undone", async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const jobId = randomUUID();
    const opened = new Date(Date.now() - 1000);
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(50), jobId, stage: 'render', at: opened });
    if (!r.granted) throw new Error('refused');
    const other: pg.Client = await t.connect();
    try {
      const out = await sweepStaleReservations(
        t.pool,
        {
          now: later(opened, 4000),
          onJobFailed: async (tx, id) => {
            await tx.query(`insert into alerts (kind, job_id) values ('written_by_hook', $1)`, [id]);
            // Meanwhile a worker finishes the stage on its own connection.
            await other.query('begin');
            await settle(other, { operationKey: r.reservation.operationKey, actualCostMicros: usd(30) });
            await other.query('commit');
          },
        },
        cfg,
      );
      expect(out).toMatchObject({ failedJobs: [], skippedJobs: [{ jobId, reason: 'no_longer_stale' }] });
    } finally {
      await other.end();
    }
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.spentCredits).toBe(30);
    const hookRows = await t.pool.query(`select count(*)::int as n from alerts where kind = 'written_by_hook' and job_id = $1`, [jobId]);
    expect(hookRows.rows[0].n).toBe(0);
    await endJob(t.pool, { jobId, endState: 'done' });
  });

  it('one job whose failing throws does not stop the others: it is reported, alerted and left as it was', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const stuck = randomUUID(), fine = randomUUID();
    const opened = new Date(Date.now() - 1000);
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId: stuck, stage: 'voice', at: opened });
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId: fine, stage: 'voice', at: later(opened, 1) });
    const loose = 'caption-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: loose, at: opened });
    const out = await sweepStaleReservations(
      t.pool,
      { now: later(opened, 4000), onJobFailed: async (_tx, id) => { if (id === stuck) throw new Error('jobs table refuses the move'); } },
      cfg,
    );
    expect(out.failedJobs).toEqual([fine]);
    expect(out.errors).toEqual([{ jobId: stuck, message: 'jobs table refuses the move' }]);
    expect(out.releasedOperations).toEqual([loose]);
    expect(await states(stuck)).toEqual(['open']);
    expect(await states(fine)).toEqual(['released']);
    const a = await t.pool.query(`select kind from alerts where job_id = $1`, [stuck]);
    expect(a.rows).toEqual([{ kind: 'sweep_error' }]);
    await endJob(t.pool, { jobId: stuck, endState: 'done' });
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
    expect(await states(jobId)).toEqual(['released']);
  });
});
