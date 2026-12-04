// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): a job blocked because its
// next stage's worst case does not fit the cap (DECISIONS-PENDING row 24). Coverage tests pass; the
// ones named FAULT or LIVENESS fail now.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, readJob, unblockJobs, expireLeases, sweepStaleJobs } from '../lib/jobs';
import { setCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('jvblocked')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 1 });

/** A job with screen and timeline finished (timeline cost 6), at scene_code, on an autopilot cap of `cap`. */
async function jobAtSceneCode(clock: FakeClock, cap: number, C?: Awaited<ReturnType<typeof makeCreator>>) {
  C ??= await makeCreator(t.pool, { autopilotCap: cap, activePlan: true });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  for (let i = 0; i < 2; i++) {
    await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: job.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
  }
  return { job, C };
}

const claim = (clock: FakeClock, onlyJobId?: string, credits = 40) =>
  claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(credits), onlyJobId }, config);

describe('jobs verify: the budget-blocked job', () => {
  it('coverage: a blocked job is not claimable, holds no slot, no lease, no reservation; the creator\'s other jobs still run', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40); // 34 left; scene_code's worst case 40
    expect(await claim(clock, job.id)).toBeNull();
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', leaseHolder: null, blocked: { shortfallCredits: 6 }, attemptsAtStage: 0 });
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
    // With the creator's limit at 1, a newer job of the same creator is claimed (its screening is free).
    clock.advance(1);
    const other = await newJob(t.pool, C.channelIds[0], clock);
    const c = await claim(clock);
    expect(c!.jobId).toBe(other.id);
    // Still blocked; many claims do not change it and count nothing.
    for (let i = 0; i < 5; i++) await claim(clock, job.id);
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', attemptsAtStage: 0, blocked: { shortfallCredits: 6 } });
  });

  it('coverage: the creator can see that the job is blocked and by how much (their own session)', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40);
    await claim(clock, job.id);
    const s: pg.Client = await t.connect();
    try {
      await s.query('begin');
      await s.query(`select set_config('request.jwt.claim.sub', $1, true)`, [C.userId]);
      await s.query('set local role authenticated');
      const r = await s.query(`select state, blocked_at is not null as blocked, blocked_shortfall_credits::int as shortfall from jobs where id = $1`, [job.id]);
      expect(r.rows).toEqual([{ state: 'queued', blocked: true, shortfall: 6 }]);
      await s.query('rollback');
    } finally {
      await s.end();
    }
  });

  it('LIVENESS: raising the cap with setCap does not unblock the job; it stays unclaimable until someone calls unblockJobs', async () => {
    const clock = new FakeClock();
    const { job, C } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull();
    const set = await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 1000 }, ledgerTestConfig());
    expect(set).toMatchObject({ ok: true, capCredits: 1000 });
    // Every sweep a scheduler might run, a day later:
    clock.advance(86_400);
    await expireLeases(t.pool, { now: clock.now() }, config);
    await sweepStaleJobs(t.pool, { now: clock.now() }, ledgerTestConfig());
    const c = await claim(clock, job.id);
    expect(c, 'budget now fits; the job should be claimable without a separate unblock call').not.toBeNull();
  });

  it('LIVENESS: a blocked job is never ended by the backstop either: it can stay queued forever', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtSceneCode(clock, 40);
    await claim(clock, job.id);
    const farFuture = new Date(clock.now().getTime() + 90 * 86_400_000); // three months on
    await expireLeases(t.pool, { now: farFuture }, config);
    const swept = await sweepStaleJobs(t.pool, { now: farFuture }, ledgerTestConfig({ reservationMaxAgeSeconds: 600 }));
    expect(swept.failedJobs).not.toContain(job.id);
    const j = (await readJob(t.pool, job.id))!;
    expect({ state: j.state, blocked: j.blocked !== null }, 'after three months the job is neither running, ended nor unblocked').not.toEqual({ state: 'queued', blocked: true });
  });

  it('CONSISTENCY (REQ-PROD-14 / 21 / 50): a job blocked part-way keeps its finished stages charged, with no video and no end', async () => {
    const clock = new FakeClock();
    // Cap fits the timeline and scene_code, then the creator lowers it (allowed by REQ-PROD-14).
    const { job, C } = await jobAtSceneCode(clock, 200);
    await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: job.id, worstCaseCredits: 40, behaviour: () => ({ do: 'finish', costCredits: 30 }) });
    expect((await readJob(t.pool, job.id))!.stage).toBe('voice');
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(36);
    await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 40 }, ledgerTestConfig());
    expect(await claim(clock, job.id)).toBeNull();
    const j = (await readJob(t.pool, job.id))!;
    expect(j).toMatchObject({ state: 'queued', stage: 'voice', blocked: { shortfallCredits: 36 } });
    // 36 credits stay recorded for a job that cannot finish; REQ-PROD-50 would release them only on a
    // failure, which never comes. Shown here, not asserted as wrong: whether this is right is row 24.
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(36);
  });

  it('a blocked job that is unblocked while the cap still does not fit is blocked again with no attempt counted', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtSceneCode(clock, 40);
    await claim(clock, job.id);
    for (let i = 0; i < 5; i++) {
      expect(await unblockJobs(t.pool, { jobId: job.id })).toBe(1);
      expect(await claim(clock, job.id)).toBeNull();
    }
    expect(await readJob(t.pool, job.id)).toMatchObject({ attemptsAtStage: 0, blocked: { shortfallCredits: 6 } });
  });
});
