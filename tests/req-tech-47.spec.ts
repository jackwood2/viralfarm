// REQ-TECH-47: finishing a stage is one transaction: the result is recorded, the stage's reservation
// settled and the job moved to its next stage. A worker whose lease has run out cannot finish: its
// late result is refused and changes nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, workerStep, usd, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, finishStage, failAttempt, expireLeases, readJob, FAILURE_REASONS } from '../lib/jobs';
import { endJob } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech47')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(credits) });

/** A job past screening, with its timeline stage claimed by `worker` on `db`. */
async function jobAtTimeline(clock: FakeClock, db: pg.Pool | pg.Client = t.pool, worker = 'A') {
  const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
  const job = await newJob(t.pool, channelIds[0], clock);
  await workerStep(t.pool, { workerId: 'screener', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish' }) });
  const claim = await claimNextStage(db, { workerId: worker, now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage: 'timeline', attempt: 1 });
  return { job, claim: claim!, channelId: channelIds[0] };
}

async function snapshot(jobId: string) {
  const job = await t.pool.query(`select state, stage, fence, lease_holder from jobs where id = $1`, [jobId]);
  const stages = await t.pool.query(`select stage, result_ref from job_stages where job_id = $1 order by stage`, [jobId]);
  const res = await t.pool.query(`select stage, state from reservations where job_id = $1 order by id`, [jobId]);
  const entries = await t.pool.query(`select stage, kind, credits::int from ledger_entries where job_id = $1 order by id`, [jobId]);
  const attempts = await t.pool.query(`select stage, attempt_no, outcome from job_attempts where job_id = $1 order by id`, [jobId]);
  return { job: job.rows[0], stages: stages.rows, res: res.rows, entries: entries.rows, attempts: attempts.rows };
}

describe('REQ-TECH-47 finishing a stage', () => {
  it('records the result, settles the reservation and advances the job together', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimeline(clock);
    expect(await openReservedCredits(t.pool, job.id)).toBe(30);

    const r = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'jobs/j/timeline/attempt-1', cost: cost(7), now: clock.now() });
    expect(r).toMatchObject({ ok: true, job: { state: 'queued', stage: 'scene_code', leaseHolder: null } });
    const s = await snapshot(job.id);
    expect(s.stages).toContainEqual({ stage: 'timeline', result_ref: 'jobs/j/timeline/attempt-1' });
    expect(s.res).toEqual([{ stage: 'timeline', state: 'settled' }]);
    expect(s.entries).toEqual([{ stage: 'timeline', kind: 'spend', credits: 7 }]);
    expect(s.attempts.at(-1)).toEqual({ stage: 'timeline', attempt_no: 1, outcome: 'finished' });

    // Finishing twice with the same claim is refused and changes nothing.
    const again = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'other', cost: cost(7), now: clock.now() });
    expect(again).toMatchObject({ ok: false, reason: 'not_current' });
    expect(await snapshot(job.id)).toEqual(s);
  });

  it('if any part fails, none of it happens', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimeline(clock);
    const before = await snapshot(job.id);
    // A cost the ledger refuses (not a whole number) fails the settle after the result was written.
    await expect(
      finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: { ...cost(1), costMicros: 1.5 }, now: clock.now() }),
    ).rejects.toThrow();
    expect(await snapshot(job.id)).toEqual(before);
    // And the stage can still be finished properly.
    expect(await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: cost(2), now: clock.now() })).toMatchObject({ ok: true });
  });

  it('a late worker finishing after its lease ran out, while its replacement works, is refused and changes nothing', async () => {
    const clock = new FakeClock();
    const connA = await t.connect();
    const connB = await t.connect();
    try {
      const { job, claim: a } = await jobAtTimeline(clock, connA, 'A');
      clock.advance(61); // A stops renewing (it is slow), the lease runs out
      const b = await claimNextStage(connB, { workerId: 'B', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
      expect(b).toMatchObject({ stage: 'timeline', attempt: 2, fence: a.fence + 1 });
      const during = await snapshot(job.id);

      // A wakes up and reports its result, while B is still working.
      const late = await finishStage(connA, { jobId: job.id, fence: a.fence, stage: 'timeline', resultRef: 'from-A', cost: cost(9), now: clock.now() });
      expect(late).toMatchObject({ ok: false, reason: 'not_current' });
      expect(await snapshot(job.id)).toEqual(during);
      expect(during.entries).toEqual([]);

      // B finishes: charged once, with B's result.
      expect(await finishStage(connB, { jobId: job.id, fence: b!.fence, stage: 'timeline', resultRef: 'from-B', cost: cost(4), now: clock.now() })).toMatchObject({ ok: true });
      const s = await snapshot(job.id);
      expect(s.stages).toContainEqual({ stage: 'timeline', result_ref: 'from-B' });
      expect(s.entries).toEqual([{ stage: 'timeline', kind: 'spend', credits: 4 }]);
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(4);
    } finally {
      await connA.end();
      await connB.end();
    }
  });

  it('a finish racing a lease expiry: exactly one of the two takes effect, never both', async () => {
    const outcomes = { finished: 0, expired: 0 };
    for (let i = 0; i < 12; i++) {
      const clock = new FakeClock();
      const { job, claim } = await jobAtTimeline(clock);
      const leaseEnd = claim.leaseExpiresAt.getTime();
      const conns = [await t.connect(), await t.connect()];
      try {
        // The worker's own clock says it is just in time; the sweeper's says the lease has run out.
        const [fin, exp] = await allAtOnce(2, async (k, ready) => {
          await ready;
          if (k === 0) {
            if (i % 2) await new Promise((r) => setImmediate(r));
            return finishStage(conns[0], { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: cost(5), now: new Date(leaseEnd - 1000) });
          }
          if (i % 2 === 0) await new Promise((r) => setImmediate(r));
          return expireLeases(conns[1], { now: new Date(leaseEnd + 1000) }, config);
        });
        const s = await snapshot(job.id);
        const finished = (fin as { ok: boolean }).ok;
        const expired = (exp as { requeued: string[] }).requeued.includes(job.id);
        expect(finished !== expired, JSON.stringify({ finished, expired })).toBe(true);
        if (finished) {
          outcomes.finished++;
          expect(s.job).toMatchObject({ state: 'queued', stage: 'scene_code' });
          expect(s.res).toEqual([{ stage: 'timeline', state: 'settled' }]);
          expect(s.entries).toEqual([{ stage: 'timeline', kind: 'spend', credits: 5 }]);
        } else {
          outcomes.expired++;
          expect(s.job).toMatchObject({ state: 'queued', stage: 'timeline', lease_holder: null });
          expect(s.res).toEqual([{ stage: 'timeline', state: 'open' }]); // stays open for the next attempt (REQ-TECH-23)
          expect(s.entries).toEqual([]);
          expect(s.attempts.at(-1)).toEqual({ stage: 'timeline', attempt_no: 1, outcome: 'lease_expired' });
        }
      } finally {
        await Promise.all(conns.map((c) => c.end()));
      }
    }
    expect(outcomes.finished + outcomes.expired).toBe(12);
  });

  it('a finish and a lease expiry, each order made certain: whichever commits first wins, the other changes nothing', async () => {
    // Expiry first: the late finish is refused.
    {
      const clock = new FakeClock();
      const { job, claim } = await jobAtTimeline(clock);
      const leaseEnd = claim.leaseExpiresAt.getTime();
      expect((await expireLeases(t.pool, { now: new Date(leaseEnd + 1000) }, config)).requeued).toEqual([job.id]);
      const before = await snapshot(job.id);
      const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: cost(5), now: new Date(leaseEnd - 1000) });
      expect(fin).toMatchObject({ ok: false, reason: 'not_current' });
      expect(await snapshot(job.id)).toEqual(before);
    }
    // Finish first: the expiry finds nothing to expire.
    {
      const clock = new FakeClock();
      const { job, claim } = await jobAtTimeline(clock);
      const leaseEnd = claim.leaseExpiresAt.getTime();
      expect(await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: cost(5), now: new Date(leaseEnd - 1000) })).toMatchObject({ ok: true });
      const before = await snapshot(job.id);
      expect(await expireLeases(t.pool, { now: new Date(leaseEnd + 1000) }, config)).toMatchObject({ requeued: [], failed: [] });
      expect(await snapshot(job.id)).toEqual(before);
    }
  });

  it('a refused late write still logs its provider cost as ViralFarm\'s, once, against its own attempt', async () => {
    const clock = new FakeClock();
    const { job, claim: a } = await jobAtTimeline(clock);
    clock.advance(61);
    const b = await claimNextStage(t.pool, { workerId: 'B', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    const before = await snapshot(job.id);
    expect(await finishStage(t.pool, { jobId: job.id, fence: a.fence, stage: 'timeline', resultRef: 'late', cost: cost(9), now: clock.now() })).toMatchObject({ ok: false, reason: 'not_current' });
    // The same late worker reports again (a retry of its own call): not logged twice.
    expect(await failAttempt(t.pool, { jobId: job.id, fence: a.fence, stage: 'timeline', error: 'x', cost: cost(9), now: clock.now() })).toMatchObject({ ok: false });
    expect(await snapshot(job.id)).toEqual(before); // nothing about the job or the cap
    const rows = await t.pool.query(`select attempt, borne_by, cost_micros::int from cost_log where job_id = $1 and stage = 'timeline' order by id`, [job.id]);
    expect(rows.rows).toEqual([{ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(9) }]);
    // A write naming the wrong stage, or a fence that is no attempt, is not a late worker: nothing logged.
    await finishStage(t.pool, { jobId: job.id, fence: a.fence, stage: 'render', resultRef: 'x', cost: cost(5), now: clock.now() });
    await finishStage(t.pool, { jobId: job.id, fence: 99, stage: 'timeline', resultRef: 'x', cost: cost(5), now: clock.now() });
    expect((await t.pool.query(`select count(*)::int as n from cost_log where job_id = $1 and stage <> 'screen'`, [job.id])).rows[0].n).toBe(1);
    expect(await finishStage(t.pool, { jobId: job.id, fence: b!.fence, stage: 'timeline', resultRef: 'from-B', cost: cost(4), now: clock.now() })).toMatchObject({ ok: true });
  });

  it('a finish that finds its reservation released (by something other than the jobs code) keeps the cost record and alert, and fails the job', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimeline(clock);
    await endJob(t.pool, { jobId: job.id, endState: 'failed' }); // the ledger alone: the job row is untouched
    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'r', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'reservation_released' });
    const s = await snapshot(job.id);
    expect(s.job).toMatchObject({ state: 'failed', stage: 'timeline' });
    expect(s.stages).toContainEqual({ stage: 'timeline', result_ref: null }); // the result is not kept
    expect(s.entries.filter((e: { kind: string }) => e.kind === 'spend').map((e: { stage: string }) => e.stage)).not.toContain('timeline');
    expect(await readJob(t.pool, job.id)).toMatchObject({ endCode: 'internal', endReason: FAILURE_REASONS.internal });
    const log = await t.pool.query(`select attempt, borne_by, cost_micros::int from cost_log where job_id = $1 and stage = 'timeline'`, [job.id]);
    expect(log.rows).toEqual([{ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(7) }]);
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1 order by id`, [job.id]);
    expect(alerts.rows.map((r) => r.kind)).toEqual(['settle_after_release', 'job_failed']);
  });

  it('a finish with the wrong stage name is refused', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimeline(clock);
    expect(await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'render', resultRef: 'r', cost: cost(1), now: clock.now() }))
      .toMatchObject({ ok: false, reason: 'wrong_stage' });
    expect((await readJob(t.pool, job.id))!.stage).toBe('timeline');
  });

  // Amended REQ-TECH-47: a late worker's reported cost is written "at no more than the stage's worst-case
  // cost; a reported figure above that is written at the worst case and an alert carries the figure
  // reported". The worst case is the figure the stage's claim reserved, in millionths, exactly (not the
  // reservation rounded up to whole credits).
  it('a late worker\'s cost is logged as reported up to the stage\'s worst case, and at the worst case above it, with an alert carrying the reported figure', async () => {
    const worst = 295_001; // 29.5001 credits: the reservation is 30 credits (300,000), the worst case is not
    for (const [reported, logged] of [[200_000, 200_000], [299_999, worst], [1_000_000, worst]] as const) {
      const clock = new FakeClock();
      const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
      const job = await newJob(t.pool, channelIds[0], clock);
      await workerStep(t.pool, { workerId: 'screener', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish' }) });
      const c = await claimNextStage(t.pool, { workerId: 'A', now: clock.now(), worstCaseMicros: () => worst, onlyJobId: job.id }, config);
      expect(c).toMatchObject({ stage: 'timeline' });
      const ws = await t.pool.query(`select worst_case_micros::int as w from job_stages where job_id = $1 and stage = 'timeline'`, [job.id]);
      expect(ws.rows[0].w).toBe(worst);
      clock.advance(61);
      await expireLeases(t.pool, { now: clock.now() }, config);
      const r = await finishStage(t.pool, {
        jobId: job.id, fence: c!.fence, token: c!.token, stage: 'timeline', resultRef: 'late', now: clock.now(),
        cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: reported },
      });
      expect(r).toMatchObject({ ok: false, reason: 'not_current' });
      const rows = await t.pool.query(`select cost_micros::int as c, borne_by, charged_micros::int as charged from cost_log where job_id = $1 and stage = 'timeline'`, [job.id]);
      expect(rows.rows).toEqual([{ c: logged, borne_by: 'viralfarm', charged: 0 }]);
      const alerts = await t.pool.query(`select detail from alerts where job_id = $1 and kind = 'late_cost_over_worst_case'`, [job.id]);
      expect(alerts.rows.map((a) => a.detail)).toEqual(reported > worst ? [{ reportedCostMicros: reported, loggedCostMicros: worst }] : []);
    }
  });

  it('the stage\'s worst case is kept with its first claim and never changed, for every connection', async () => {
    const clock = new FakeClock();
    const { job } = await jobAtTimeline(clock);
    await expect(t.pool.query(`update job_stages set worst_case_micros = 1 where job_id = $1 and stage = 'timeline'`, [job.id])).rejects.toMatchObject({ code: '23514' });
    // Phase-4 G3: screening keeps its worst case too (the bound on a late screening cost), though it is never reserved.
    const screen = await t.pool.query(`select worst_case_micros::text as w from job_stages where job_id = $1 and stage = 'screen'`, [job.id]);
    expect(screen.rows[0].w).not.toBeNull();
    const res = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and stage = 'screen'`, [job.id]);
    expect(res.rows[0].n).toBe(0);
  });
});
