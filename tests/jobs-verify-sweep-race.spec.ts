// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): the stuck-reservation
// backstop (sweepStaleJobs, REQ-TECH-26) racing finishes and claims.
//
// The sweep first lists the jobs with an old open reservation, then handles them one by one, each in
// its own transaction that runs the ledger's endJob(failed) FIRST and the jobs hook (which looks at
// the job's state) LAST. Between the list and a job's own transaction the job can move on.
//
// FAULT (fails now): a job that finishes its last stage in that window ends `done`, and the sweep
// then refunds every stage it was charged for: the creator gets the video free, and an alert says a
// stuck job was failed although the job is done.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, usd, jobRecordedCredits } from './helpers/jobs-db';
import { claimNextStage, finishStage, readJob, sweepStaleJobs, type Claim } from '../lib/jobs';
import { checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('jvsweeprace')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const ledger = ledgerTestConfig({ reservationMaxAgeSeconds: 600 });
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(credits) });

/** Waits until at least n backends of this test database wait on a lock. */
async function waitForLockWaiters(n: number, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const { rows } = await t.pool.query(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rows[0].n >= n) return;
    if (Date.now() - start > timeoutMs) throw new Error(`no ${n} lock waiters after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** An autopilot job run up to `stage`, claimed (attempt 1) at clock.now(). Earlier charged stages cost 10 each. */
async function jobClaimedAt(stage: 'timeline' | 'render' | 'check', clock: FakeClock, worker = 'w'): Promise<{ claim: Claim; channelId: string }> {
  const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  for (let i = 0; i < 10; i++) {
    const j = await readJob(t.pool, job.id);
    if (j!.stage === stage) break;
    await workerStep(t.pool, { workerId: 'pre', clock, config, onlyJobId: job.id, worstCaseCredits: 30, behaviour: () => ({ do: 'finish', costCredits: 10 }) });
  }
  const claim = await claimNextStage(t.pool, { workerId: worker, now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage });
  return { claim: claim!, channelId: C.channelIds[0] };
}

describe('jobs verify: the backstop sweep racing finishes', () => {
  it('FAULT: a job that finishes its last stage while the sweep is working through its list is refunded although it is done', async () => {
    const clock = new FakeClock();
    // Job 1: genuinely stuck (its timeline reservation is old). Job 2: at its last stage, whose
    // reservation is also old (for example it waited a long time for a slot), and its worker is
    // still holding it and about to finish.
    const j1 = await jobClaimedAt('timeline', clock, 'stuck');
    clock.advance(1);
    const j2 = await jobClaimedAt('check', clock, 'finisher');
    expect(await jobRecordedCredits(t.pool, j2.claim.jobId)).toBe(40); // timeline, scene_code, voice, render

    // Slow the sweep down on job 1 (as a long list would): another session holds job 1's reservation row.
    const blocker = await t.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select 1 from reservations where job_id = $1 for update`, [j1.claim.jobId]);
      const sweepAt = new Date(clock.now().getTime() + 3600_000);
      const sweep = sweepStaleJobs(t.pool, { now: sweepAt }, ledger);
      await waitForLockWaiters(1);

      // Job 2's worker finishes the check stage normally, inside its lease (its own clock).
      const fin = await finishStage(t.pool, {
        jobId: j2.claim.jobId, fence: j2.claim.fence, stage: 'check', resultRef: 'jobs/j2/check/attempt-1', cost: cost(10), now: clock.now(),
      });
      expect(fin).toMatchObject({ ok: true, job: { state: 'done' } });
      expect(await jobRecordedCredits(t.pool, j2.claim.jobId)).toBe(50);

      await blocker.query('rollback');
      const swept = await sweep;
      expect(swept.failedJobs).toContain(j1.claim.jobId);

      // The finished job: still done, every stage's result saved...
      const j = await readJob(t.pool, j2.claim.jobId);
      expect(j).toMatchObject({ state: 'done', endReason: null });
      // ...and it must still be charged for its five charged stages. It is not: the sweep offset them all.
      const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [j2.claim.jobId]);
      expect(
        { recorded: await jobRecordedCredits(t.pool, j2.claim.jobId), alerts: alerts.rows.map((r) => r.kind), reportedFailed: swept.failedJobs.includes(j2.claim.jobId) },
        'a done job keeps its spend; the sweep must not refund it or report it failed',
      ).toEqual({ recorded: 50, alerts: [], reportedFailed: false });
    } finally {
      await blocker.end();
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('FAULT: the same window refunds a timeline the creator discarded (REQ-TECH-50, REQ-PROD-20: only the timeline\'s spend is kept)', async () => {
    const clock = new FakeClock();
    const stuck = await jobClaimedAt('timeline', clock, 'stuck');
    clock.advance(1);
    // A manual job whose timeline reservation is also old, its worker about to finish.
    const C = await makeCreator(t.pool, { manualCap: 100_000 });
    const m = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
    await workerStep(t.pool, { workerId: 'pre', clock, config, onlyJobId: m.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    const mc = await claimNextStage(t.pool, { workerId: 'tl', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: m.id }, config);
    expect(mc).toMatchObject({ stage: 'timeline' });
    const blocker = await t.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select 1 from reservations where job_id = $1 for update`, [stuck.claim.jobId]);
      const sweep = sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
      await waitForLockWaiters(1);
      expect(await finishStage(t.pool, { jobId: m.id, fence: mc!.fence, stage: 'timeline', resultRef: 'tl', cost: cost(8), now: clock.now() })).toMatchObject({ ok: true, job: { state: 'waiting_approval' } });
      const { discardTimeline } = await import('../lib/jobs');
      expect(await discardTimeline(t.pool, { jobId: m.id, creatorId: C.creatorId })).toMatchObject({ ok: true, job: { state: 'done' } });
      expect(await jobRecordedCredits(t.pool, m.id)).toBe(8);
      await blocker.query('rollback');
      await sweep;
    } finally {
      await blocker.end();
    }
    expect((await readJob(t.pool, m.id))!.state).toBe('done');
    expect(await jobRecordedCredits(t.pool, m.id), 'a discarded timeline keeps its spend').toBe(8);
  });

  /**
   * Crosses the locks so the sweep and a finish deadlock: the sweep takes job B's reservation, then
   * waits for the cap's period row (held by a blocker); the finish takes B's job row, then waits for
   * the reservation; the blocker lets go; the sweep goes on to B's job row: a deadlock. Postgres checks
   * for one deadlock_timeout (1 s) after a session starts waiting. Measured here: releasing the blocker
   * after 1.5 s usually makes the finish the victim, releasing it at once usually the sweep; under load
   * either can happen, so each test repeats until the victim it is about was the victim.
   * Job A is stuck on another cap and is failed (and committed) by the sweep before the deadlock.
   */
  async function crossed(holdMs: number) {
    const clock = new FakeClock();
    const a = await jobClaimedAt('timeline', clock, 'stuckA');
    clock.advance(1);
    const b = await jobClaimedAt('render', clock, 'finisherB');
    const capRow = await t.pool.query(`select cap_id, period_start from reservations where job_id = $1 and stage = 'render'`, [b.claim.jobId]);
    const deadlocks = async () => (await t.pool.query(`select deadlocks::int as n from pg_stat_database where datname = current_database()`)).rows[0].n;
    const before = await deadlocks();
    const blocker = await t.connect();
    const finisher = await t.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select 1 from cap_periods where cap_id = $1 and period_start = $2 for update`, [capRow.rows[0].cap_id, capRow.rows[0].period_start]);
      const sweep = sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
      await waitForLockWaiters(1);
      const fin = finishStage(finisher, {
        jobId: b.claim.jobId, fence: b.claim.fence, stage: 'render', resultRef: 'jobs/b/render/attempt-1', cost: cost(10), now: clock.now(),
      });
      await waitForLockWaiters(2);
      if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
      await blocker.query('rollback');
      const [s, f] = await Promise.all([sweep, fin]);
      const jb = (await readJob(t.pool, b.claim.jobId))!;
      const spendsB = await t.pool.query(`select stage from ledger_entries where job_id = $1 and kind = 'spend'`, [b.claim.jobId]);
      const openB = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [b.claim.jobId]);
      return {
        a, b, s, f, jb, recordedB: await jobRecordedCredits(t.pool, b.claim.jobId), spendStagesB: spendsB.rows.map((r) => r.stage),
        openB: openB.rows[0].n, aState: (await readJob(t.pool, a.claim.jobId))!.state, newDeadlocks: (await deadlocks()) - before,
        returned: s.failedJobs.map((id) => (id === a.claim.jobId ? 'A' : id === b.claim.jobId ? 'B' : 'other')),
      };
    } finally {
      await blocker.end();
      await finisher.end();
    }
  }

  it('a forced deadlock, finish as victim: it is retried and refused; B failed and refunded; nothing lost or doubled', async () => {
    let r = await crossed(1500);
    for (let k = 0; k < 10 && r.f.ok; k++) r = await crossed(1500);
    console.log('[jobs-verify] finish-victim round:', JSON.stringify({ deadlocks: r.newDeadlocks, finish: r.f, B: r.jb.state, recordedB: r.recordedB, returned: r.returned }));
    expect(r.newDeadlocks).toBe(1);
    expect(r.f).toMatchObject({ ok: false, reason: 'not_current' });
    expect(r.jb.state).toBe('failed');
    expect(r.recordedB).toBe(0);
    expect(r.openB).toBe(0);
    expect(new Set(r.spendStagesB).size).toBe(r.spendStagesB.length); // never two spends for one stage
    expect(r.aState).toBe('failed');
    expect(r.returned.sort()).toEqual(['A', 'B']);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('a forced deadlock, sweep as victim: money stays consistent, nothing doubled (B may still be failed by the retried sweep)', async () => {
    let r = await crossed(0);
    for (let k = 0; k < 10 && !r.f.ok; k++) r = await crossed(0);
    console.log('[jobs-verify] sweep-victim round:', JSON.stringify({ deadlocks: r.newDeadlocks, finish: r.f.ok, B: r.jb.state, stage: r.jb.stage, recordedB: r.recordedB, returned: r.returned }));
    expect(r.newDeadlocks).toBe(1);
    expect(r.f).toMatchObject({ ok: true }); // the finish committed
    expect(new Set(r.spendStagesB).size).toBe(r.spendStagesB.length);
    expect(r.openB).toBe(0);
    // Either B carries on charged for four stages, or the retried sweep (whose list was read before the
    // finish committed) failed it and refunded everything. Both are consistent; nothing is lost.
    if (r.jb.state === 'failed') expect(r.recordedB).toBe(0);
    else expect({ state: r.jb.state, stage: r.jb.stage, recordedB: r.recordedB }).toEqual({ state: 'queued', stage: 'check', recordedB: 40 });
    expect(r.aState).toBe('failed');
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('FAULT (minor): after the sweep is retried on a deadlock, it does not report job A, which it had failed before the deadlock', async () => {
    let r = await crossed(0);
    for (let k = 0; k < 10 && !r.f.ok; k++) r = await crossed(0);
    expect(r.f).toMatchObject({ ok: true }); // the sweep was the victim and was retried
    expect(r.newDeadlocks).toBe(1);
    expect(r.aState).toBe('failed');
    expect(r.returned, 'job A was failed by this sweepStaleJobs call').toContain('A');
  });
});
