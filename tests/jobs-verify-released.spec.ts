// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): finishStage when the
// ledger reports the stage's reservation already released, and the cost of work whose write is refused.
//
// finishStage settles inside its transaction. If settle answers `not_charged` (reservation released),
// settle has already written a cost-log row (borne by ViralFarm) and an alert, and then finishStage
// throws its private Rollback, which undoes those two rows as well as everything else.
//
// The jobs code itself only releases a live job's reservation together with ending the job, so this
// is reached when something else released it. Phase 1 used the ledger's own backstop without the jobs
// hook; since the phase-2 fix that sweep fails nothing without the hook, so the tests now use the
// ledger's exported release() on the stage's key.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, usd, jobRecordedCredits } from './helpers/jobs-db';
import { claimNextStage, finishStage, failAttempt, readJob, sweepStaleJobs, expireLeases } from '../lib/jobs';
import { sweepStaleReservations, checkStoredTotals, release, stageOperationKey } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('jvreleased')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const ledger = ledgerTestConfig({ reservationMaxAgeSeconds: 600 });
const cost = (credits: number) => ({ provider: 'fake-llm', unit: 'tokens', unitsUsed: 1234, costMicros: usd(credits) });

async function jobAtTimelineClaimed(clock: FakeClock) {
  const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  await workerStep(t.pool, { workerId: 'screener', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
  const claim = await claimNextStage(t.pool, { workerId: 'w1', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage: 'timeline', attempt: 1 });
  return { job, claim: claim!, channelId: C.channelIds[0] };
}

const costRows = async (jobId: string, stage: string) =>
  (await t.pool.query(`select attempt, borne_by, cost_micros::int from cost_log where job_id = $1 and stage = $2 order by id`, [jobId, stage])).rows;

describe('jobs verify: finishing a stage whose reservation was already released', () => {
  // Phase 2 (2026-12-04). Phase 1 reached a released reservation under a running job through the
  // ledger's own sweep with no hook. That sweep now fails no job without the jobs hook (it reports
  // 'no_hook'), so these two tests reach the same state through the ledger's exported release(),
  // the one path left, and assert the fixed behaviour: the cost row and the alert are kept, and the
  // job is failed at once instead of burning its attempts.
  it('the ledger sweep with no hook leaves a running job and its reservation alone', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtTimelineClaimed(clock);
    const swept = await sweepStaleReservations(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
    expect(swept.failedJobs).toEqual([]);
    expect(swept.skippedJobs).toContainEqual({ jobId: job.id, reason: 'no_hook' });
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'running', stage: 'timeline' });
    const open = await t.pool.query(`select state from reservations where job_id = $1 and stage = 'timeline'`, [job.id]);
    expect(open.rows).toEqual([{ state: 'open' }]);
  });

  it('a finish that finds its reservation released keeps the provider cost (as ViralFarm\'s) and the alert, and fails the job cleanly', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimelineClaimed(clock);
    await release(t.pool, { operationKey: stageOperationKey(job.id, 'timeline') });
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'running', stage: 'timeline' });

    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'jobs/x/timeline/attempt-1', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'reservation_released' });
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1 order by id`, [job.id]);
    expect({ costLog: await costRows(job.id, 'timeline'), alerts: alerts.rows.map((r) => r.kind) }).toEqual({
      costLog: [{ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(7) }],
      alerts: ['settle_after_release', 'job_failed'],
    });
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'failed', endCode: 'internal', stage: 'timeline' });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('such a job does not burn its attempts: one refused finish, the job failed, no further claim; a released reservation found at a claim never runs the stage', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimelineClaimed(clock);
    await release(t.pool, { operationKey: stageOperationKey(job.id, 'timeline') });
    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r1', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'reservation_released' });
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    expect(await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config)).toBeNull();
    const attempts = await t.pool.query(`select count(*)::int as n from job_attempts where job_id = $1 and stage = 'timeline'`, [job.id]);
    expect(attempts.rows[0].n).toBe(1);

    // The same, released while the job is queued between attempts: the claim must not run the stage.
    const second = await jobAtTimelineClaimed(clock);
    expect(await failAttempt(t.pool, { jobId: second.job.id, fence: second.claim.fence, stage: 'timeline', error: 'e', now: clock.now() }, config)).toMatchObject({ ok: true, jobFailed: false });
    await release(t.pool, { operationKey: stageOperationKey(second.job.id, 'timeline') });
    expect(await claimNextStage(t.pool, { workerId: 'w3', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: second.job.id }, config)).toBeNull();
    expect(await readJob(t.pool, second.job.id)).toMatchObject({ state: 'failed', endCode: 'internal' });
    const att2 = await t.pool.query(`select count(*)::int as n from job_attempts where job_id = $1 and stage = 'timeline'`, [second.job.id]);
    expect(att2.rows[0].n).toBe(1);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('with the jobs backstop (sweepStaleJobs) the job is failed in the same transaction, so a late finish is refused as stale', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimelineClaimed(clock);
    await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
    expect((await readJob(t.pool, job.id))!.state).toBe('failed');
    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'late', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'not_current' });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
  });

  it('REQ-TECH-47 as amended: a stale worker\'s refused finish still logs its real provider cost as ViralFarm\'s (phase 1: a requirements conflict)', async () => {
    const clock = new FakeClock();
    const { job, claim: a } = await jobAtTimelineClaimed(clock);
    clock.advance(61); // A's lease runs out; B takes over
    const b = await claimNextStage(t.pool, { workerId: 'B', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    expect(b).toMatchObject({ attempt: 2 });
    // A did the work and paid the provider, then reports late: refused, "changes nothing" (REQ-TECH-47).
    expect(await finishStage(t.pool, { jobId: job.id, fence: a.fence, stage: 'timeline', resultRef: 'from-A', cost: cost(9), now: clock.now() }))
      .toMatchObject({ ok: false, reason: 'not_current' });
    await finishStage(t.pool, { jobId: job.id, fence: b!.fence, stage: 'timeline', resultRef: 'from-B', cost: cost(4), now: clock.now() });
    // REQ-TECH-24: "Every provider call's actual cost, whoever bears it, is written ... reruns appear only there."
    const rows = await costRows(job.id, 'timeline');
    expect(rows, 'attempt 1 (A) spent 9 credits at the provider; REQ-TECH-24 wants it logged as ViralFarm\'s').toContainEqual({ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(9) });
  });
});
