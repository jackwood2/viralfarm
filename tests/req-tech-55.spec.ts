// REQ-TECH-55: a job whose next stage does not fit the remaining budget waits for budget: it holds no
// worker, no lease and no place among the creator's running jobs, counts no attempt, keeps what its
// finished stages were charged, and shows the creator the shortfall. It is tried again, with nobody
// having to act, when its cap is raised and when a new budget period starts. The creator can end it,
// which is a discard of what remains and refunds nothing already charged.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, readJob, discardWaitingJob, expireLeases, sweepStaleJobs, reportRefusal, loadJobsConfig } from '../lib/jobs';
import { setCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech55')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 1, budgetRecheckSeconds: 300 });

/** A job with screen and timeline finished (the timeline charged 6), now at scene_code, on an autopilot cap. */
async function jobAtSceneCode(clock: FakeClock, cap: number) {
  const C = await makeCreator(t.pool, { autopilotCap: cap, activePlan: true });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  for (let i = 0; i < 2; i++) {
    await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: job.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
  }
  expect((await readJob(t.pool, job.id))!.stage).toBe('scene_code');
  return { job, C };
}

const claim = (clock: FakeClock, onlyJobId?: string, credits = 40) =>
  claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(credits), onlyJobId }, config);

/** The first instant of the next UTC month after `d`. */
const nextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 1));

describe('REQ-TECH-55 a job waiting for budget', () => {
  it('BUDGET_RECHECK_SECONDS is a config constant from the environment', () => {
    expect(loadJobsConfig({ BUDGET_RECHECK_SECONDS: '90' }).budgetRecheckSeconds).toBe(90);
    expect(() => loadJobsConfig({ BUDGET_RECHECK_SECONDS: 'soon' })).toThrow();
  });

  it('waits holding no worker, lease, slot or attempt; keeps its charges; shows the shortfall', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40); // 34 left; scene_code's worst case 40
    expect(await claim(clock, job.id)).toBeNull();
    expect(await readJob(t.pool, job.id)).toMatchObject({
      state: 'queued', stage: 'scene_code', leaseHolder: null, attemptsAtStage: 0, blocked: { shortfallCredits: 6 },
    });
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(6);
    // It takes no place among the running jobs: with the limit at 1, the creator's next job runs.
    const other = await newJob(t.pool, C.channelIds[0], clock);
    expect((await claim(clock))!.jobId).toBe(other.id);
  });

  it('raising the cap makes it claimable again with no call by hand', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull();
    clock.advance(1); // far less than the re-check interval
    expect(await claim(clock, job.id)).toBeNull();
    expect((await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 1000 }, ledgerTestConfig())).ok).toBe(true);
    const c = await claim(clock, job.id);
    expect(c).toMatchObject({ jobId: job.id, stage: 'scene_code', attempt: 1 });
    expect((await readJob(t.pool, job.id))!.blocked).toBeNull();
  });

  it('a new budget period makes it claimable again with no call by hand', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull();
    // A scheduler's lease sweep (or any claim) at the turn of the month wakes it: the cap is full again.
    const turned = new FakeClock(nextMonth(clock.now()));
    await expireLeases(t.pool, { now: turned.now() }, config);
    expect((await readJob(t.pool, job.id))!.blocked).toBeNull();
    const c = await claim(turned, job.id);
    expect(c).toMatchObject({ stage: 'scene_code', attempt: 1 });
    // Its new reservation counts in the new month.
    const { rows } = await t.pool.query(`select period_start::text as p from reservations where job_id = $1 and stage = 'scene_code'`, [job.id]);
    expect(rows[0].p).toBe(`${turned.now().getUTCFullYear()}-${String(turned.now().getUTCMonth() + 1).padStart(2, '0')}-01`);
  });

  it('budget freed by another job is found by the re-check; if it still does not fit, the job waits again with no attempt', async () => {
    const clock = new FakeClock();
    // Cap 80: job 1 spends 6 (timeline); job 2 also spends 6 and holds 40 for its scene_code.
    const C = await makeCreator(t.pool, { autopilotCap: 80 });
    const run = async () => {
      const j = await newJob(t.pool, C.channelIds[0], clock);
      for (let i = 0; i < 2; i++) await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: j.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
      return j;
    };
    const j1 = await run();
    const j2 = await run();
    // A higher limit, so only budget holds job 1 back, and a long lease so job 2 holds its stage throughout.
    const wide = jobsTestConfig({ maxConcurrentJobs: 5, budgetRecheckSeconds: 300, leaseSeconds: 3600 });
    const c2 = await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: j2.id }, wide);
    expect(c2).toMatchObject({ stage: 'scene_code' }); // holds 40: 80 - 12 - 40 = 28 left
    expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: j1.id }, wide)).toBeNull();
    expect((await readJob(t.pool, j1.id))!.blocked).toMatchObject({ shortfallCredits: 12 });

    // Still short at the re-check: waits again, no attempt counted.
    clock.advance(301);
    expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: j1.id }, wide)).toBeNull();
    expect(await readJob(t.pool, j1.id)).toMatchObject({ attemptsAtStage: 0, blocked: { shortfallCredits: 12 } });
    expect((await readJob(t.pool, j1.id))!.blocked!.at.getTime()).toBe(clock.now().getTime());

    // Job 2 is refused: its 46 credits come back. The next claim's wake finds job 1 now fits (no need
    // to wait for the re-check) and claims it.
    expect(await reportRefusal(t.pool, { jobId: j2.id, fence: c2!.fence, stage: 'scene_code', reason: 'no', now: clock.now() })).toMatchObject({ ok: true });
    clock.advance(1);
    expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: j1.id }, wide)).toMatchObject({ stage: 'scene_code', attempt: 1 });
  });

  it('while short, the shortfall is always shown and the job can always be ended, also after a raise that is not enough while the creator\'s slots are full', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull(); // short 6
    const busy = await newJob(t.pool, C.channelIds[0], clock);
    expect(await claim(clock, busy.id)).toMatchObject({ stage: 'screen' }); // the only slot (limit 1)
    await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 42 }, ledgerTestConfig());
    await claim(clock); // a claim's wake: 42 - 6 = 36 left, so 4 short
    expect((await readJob(t.pool, job.id))!.blocked).toMatchObject({ shortfallCredits: 4 });
    // Lowering the cap does not change the mark.
    await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 41 }, ledgerTestConfig());
    await claim(clock);
    expect((await readJob(t.pool, job.id))!.blocked).toMatchObject({ shortfallCredits: 4 });
    expect(await discardWaitingJob(t.pool, { jobId: job.id, creatorId: C.creatorId })).toMatchObject({ ok: true, job: { state: 'done' } });
  });

  it('the creator can end it: a discard of what remains, nothing already charged refunded', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull();
    const stranger = await makeCreator(t.pool, {});
    expect(await discardWaitingJob(t.pool, { jobId: job.id, creatorId: stranger.creatorId })).toMatchObject({ ok: false, reason: 'not_found' });
    const r = await discardWaitingJob(t.pool, { jobId: job.id, creatorId: C.creatorId });
    expect(r).toMatchObject({ ok: true, job: { state: 'done', stage: null, blocked: null } });
    expect(r.ok && r.job.discardedAt).toBeInstanceOf(Date);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(6);
    const releases = await t.pool.query(`select count(*)::int as n from ledger_entries where job_id = $1 and kind = 'release'`, [job.id]);
    expect(releases.rows[0].n).toBe(0);
    expect(await claim(clock, job.id)).toBeNull();
    // Only a job waiting for budget can be ended this way.
    const busy = await newJob(t.pool, C.channelIds[0], clock);
    expect(await discardWaitingJob(t.pool, { jobId: busy.id, creatorId: C.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_for_budget' });
  });

  it('the database refuses to end a queued job that is not waiting for budget, and the backstop never touches a waiting job', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtSceneCode(clock, 40);
    const q = await newJob(t.pool, (await makeCreator(t.pool, { autopilotCap: 100 })).channelIds[0], clock);
    await expect(t.pool.query(`update jobs set state = 'done', stage = null, discarded_at = now() where id = $1`, [q.id])).rejects.toMatchObject({ code: '23514' });
    expect(await claim(clock, job.id)).toBeNull();
    const swept = await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 86_400_000) }, ledgerTestConfig({ reservationMaxAgeSeconds: 600 }));
    expect(swept.failedJobs).not.toContain(job.id);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(6);
  });
});
