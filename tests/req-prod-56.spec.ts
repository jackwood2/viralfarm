// REQ-PROD-56: at most MAX_CONCURRENT_JOBS jobs run at once per creator; further jobs wait in the
// queue rather than being rejected. Library level.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, usd } from './helpers/jobs-db';
import { claimNextStage, finishStage, reportRefusal, readJob, loadJobsConfig, JobsError } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('prod56')));
afterAll(async () => t?.drop());

describe('REQ-PROD-56 the per-creator concurrency limit', () => {
  it('MAX_CONCURRENT_JOBS is one config constant from the environment, with no default', async () => {
    expect(loadJobsConfig({ MAX_CONCURRENT_JOBS: '3' }).maxConcurrentJobs).toBe(3);
    expect(loadJobsConfig({}).maxConcurrentJobs).toBeUndefined();
    expect(() => loadJobsConfig({ MAX_CONCURRENT_JOBS: '0' })).toThrow();
    // Claiming without a value fails loudly rather than guessing one.
    await expect(
      claimNextStage(t.pool, { workerId: 'w', worstCaseMicros: flatWorstCase() }, { ...loadJobsConfig({}), maxConcurrentJobs: undefined }),
    ).rejects.toBeInstanceOf(JobsError);
  });

  it('with MAX_CONCURRENT_JOBS jobs running, one more job queues and starts when a slot frees', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 3 });
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const jobs = [];
    for (let i = 0; i < 4; i++) {
      jobs.push(await newJob(t.pool, C.channelIds[0], clock));
      clock.advance(1);
    }
    // Creating the fourth was accepted, not rejected.
    expect(jobs.map((j) => j.state)).toEqual(['queued', 'queued', 'queued', 'queued']);

    const claims = [];
    for (let i = 0; i < 4; i++) {
      claims.push(await claimNextStage(t.pool, { workerId: `w${i}`, now: clock.now(), worstCaseMicros: flatWorstCase() }, config));
    }
    expect(claims.slice(0, 3).map((c) => c!.jobId)).toEqual(jobs.slice(0, 3).map((j) => j.id));
    expect(claims[3]).toBeNull();
    expect((await readJob(t.pool, jobs[3].id))!.state).toBe('queued');

    // The first job's stage finishes and it goes back to the queue for its next stage. Oldest first:
    // its next stage is served before the newer waiting job.
    const c0 = claims[0]!;
    await finishStage(t.pool, { jobId: c0.jobId, fence: c0.fence, stage: c0.stage, resultRef: 'r', now: clock.now(), cost: { provider: 'p', unit: 'u', unitsUsed: 1, costMicros: usd(1) } });
    const next = await claimNextStage(t.pool, { workerId: 'w9', now: clock.now(), worstCaseMicros: flatWorstCase() }, config);
    expect(next!.jobId).toBe(jobs[0].id);

    // A job that stops running (here it is refused) frees its slot, and the queued job starts.
    await reportRefusal(t.pool, { jobId: next!.jobId, fence: next!.fence, stage: next!.stage, reason: 'no', now: clock.now() });
    const started = await claimNextStage(t.pool, { workerId: 'w10', now: clock.now(), worstCaseMicros: flatWorstCase() }, config);
    expect(started!.jobId).toBe(jobs[3].id);
  });
});
