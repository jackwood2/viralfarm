// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): the stuck-reservation
// backstop (sweepStaleJobs, REQ-TECH-26) racing finishes and claims.
//
// The sweep first lists the jobs with an old open reservation, then handles them one by one, each in
// its own transaction that runs the ledger's endJob(failed) FIRST and the jobs hook (which looks at
// the job's state) LAST. Between the list and a job's own transaction the job can move on.
//
// Phase 1 FAULT: a job that finished its last stage in that window ended `done`, and the sweep then
// refunded every stage it was charged for. Phase 2 (2026-12-04): fixed (the hook runs first, under the
// job's row lock, and the ledger re-checks under lock); the first two tests now pass and stay as
// coverage; the three deadlock tests at the end were rewritten for the fixed lock order.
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
   * Phase 2 (2026-12-04). Phase 1 crossed the locks so that the sweep and a finish deadlocked: the sweep
   * then took a job's reservation and period counter before its row, the finish the other way round.
   * The fix makes the sweep's hook take the job's row first, as every jobs function does, so the
   * same set-up must now give NO deadlock, whichever side reaches job B first:
   *  - 'sweep-first': the sweep holds B's row and waits for B's period counter (held by a blocker);
   *    the finish then waits for B's row. The sweep fails B; the finish is refused as stale.
   *  - 'finish-first': the finish holds B's row and waits for the counter; the sweep's hook then waits
   *    for B's row. The finish commits; the sweep finds B no longer stale and leaves it alone.
   * Job A is stuck on another cap and is failed by the same sweep in both. If the sweep went back to
   * refunding before it locks the job, 'sweep-first' deadlocks again and these tests fail.
   */
  async function crossed(order: 'sweep-first' | 'finish-first') {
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
      const startSweep = () => sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
      const startFinish = () => finishStage(finisher, {
        jobId: b.claim.jobId, fence: b.claim.fence, stage: 'render', resultRef: 'jobs/b/render/attempt-1', cost: cost(10), now: clock.now(),
      });
      let sweep: ReturnType<typeof startSweep>;
      let fin: ReturnType<typeof startFinish>;
      if (order === 'sweep-first') {
        sweep = startSweep();
        await waitForLockWaiters(1);
        fin = startFinish();
      } else {
        fin = startFinish();
        await waitForLockWaiters(1);
        sweep = startSweep();
      }
      await waitForLockWaiters(2);
      // Longer than deadlock_timeout (1 s), so Postgres would have found a cycle if there were one.
      await new Promise((r) => setTimeout(r, 1500));
      await blocker.query('rollback');
      const [s, f] = await Promise.all([sweep, fin]);
      const jb = (await readJob(t.pool, b.claim.jobId))!;
      const spendsB = await t.pool.query(`select stage from ledger_entries where job_id = $1 and kind = 'spend'`, [b.claim.jobId]);
      const openB = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [b.claim.jobId]);
      const name = (id?: string) => (id === a.claim.jobId ? 'A' : id === b.claim.jobId ? 'B' : 'other');
      return {
        a, b, s, f, jb, recordedB: await jobRecordedCredits(t.pool, b.claim.jobId), spendStagesB: spendsB.rows.map((r) => r.stage),
        openB: openB.rows[0].n, aState: (await readJob(t.pool, a.claim.jobId))!.state, newDeadlocks: (await deadlocks()) - before,
        returned: s.failedJobs.map(name),
        skipped: s.skippedJobs.map((x) => `${name(x.jobId)}:${x.reason}`),
        errors: s.errors.map((x) => name(x.jobId)),
      };
    } finally {
      await blocker.end();
      await finisher.end();
    }
  }

  it('the old forced deadlock, sweep first: no deadlock; the sweep fails B and the finish is refused as stale; nothing lost or doubled', async () => {
    const r = await crossed('sweep-first');
    console.log('[jobs-verify2] sweep-first:', JSON.stringify({ deadlocks: r.newDeadlocks, finish: r.f, B: r.jb.state, recordedB: r.recordedB, returned: r.returned, skipped: r.skipped }));
    expect(r.newDeadlocks).toBe(0);
    expect(r.f).toMatchObject({ ok: false, reason: 'not_current' });
    expect(r.jb).toMatchObject({ state: 'failed', endCode: 'stuck' });
    expect(r.recordedB).toBe(0);
    expect(r.openB).toBe(0);
    expect(new Set(r.spendStagesB).size).toBe(r.spendStagesB.length); // never two spends for one stage
    expect(r.aState).toBe('failed');
    expect(r.returned.sort()).toEqual(['A', 'B']);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('the old forced deadlock, finish first: no deadlock; the finish commits and keeps its charge; the sweep leaves B alone', async () => {
    const r = await crossed('finish-first');
    console.log('[jobs-verify2] finish-first:', JSON.stringify({ deadlocks: r.newDeadlocks, finish: r.f.ok, B: r.jb.state, stage: r.jb.stage, recordedB: r.recordedB, returned: r.returned, skipped: r.skipped }));
    expect(r.newDeadlocks).toBe(0);
    expect(r.f).toMatchObject({ ok: true });
    expect({ state: r.jb.state, stage: r.jb.stage, recordedB: r.recordedB, openB: r.openB }).toEqual({ state: 'queued', stage: 'check', recordedB: 40, openB: 0 });
    expect(new Set(r.spendStagesB).size).toBe(r.spendStagesB.length);
    expect(r.aState).toBe('failed');
    expect(r.returned).toEqual(['A']);
    expect(r.skipped).toEqual(['B:no_longer_stale']);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('the sweep reports every job it listed exactly once, and job A (failed before B was reached) in both orders', async () => {
    for (const order of ['sweep-first', 'finish-first'] as const) {
      const r = await crossed(order);
      const named = [...r.returned, ...r.skipped.map((x) => x.split(':')[0]), ...r.errors];
      expect(named.filter((x) => x !== 'other').sort(), order).toEqual(['A', 'B']);
      expect(r.returned, order).toContain('A');
      expect(r.errors, order).toEqual([]);
    }
  });
});
