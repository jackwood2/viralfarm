// REQ-TECH-48: an attempt is counted when a stage is claimed. A reported failure and a lease that
// runs out both end the attempt. When the third attempt at a stage ends without finishing, the job
// becomes failed, REQ-TECH-25 runs, and an alert record is written. No fourth claim is possible.
// Also here: a reservation refused for lack of budget is not an attempt, and leaves the job in a
// state the creator can see.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, workerStep, usd, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, failAttempt, expireLeases, readJob, unblockJobs, FAILURE_REASONS } from '../lib/jobs';
import { getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech48')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });

/** A job with screen and timeline finished (timeline charged), now at scene_code. */
async function jobAtSceneCode(clock: FakeClock, cap = 10_000) {
  const { channelIds } = await makeCreator(t.pool, { autopilotCap: cap });
  const job = await newJob(t.pool, channelIds[0], clock);
  for (let i = 0; i < 2; i++) {
    await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: job.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
  }
  expect((await readJob(t.pool, job.id))!.stage).toBe('scene_code');
  return { job, channelId: channelIds[0] };
}

const claim = (clock: FakeClock, jobId: string, w = 'w') =>
  claimNextStage(t.pool, { workerId: w, now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: jobId }, config);

describe('REQ-TECH-48 attempts and the hard maximum of three', () => {
  for (const ends of [
    ['fail', 'fail', 'fail'],
    ['expire', 'expire', 'expire'],
    ['fail', 'expire', 'fail'],
    ['expire', 'fail', 'expire'],
  ] as const) {
    it(`three attempts ended by ${ends.join(', ')} fail the job, release its budget, write an alert; no fourth claim`, async () => {
      const clock = new FakeClock();
      const { job, channelId } = await jobAtSceneCode(clock);
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(6);

      for (let n = 1; n <= 3; n++) {
        const c = await claim(clock, job.id);
        expect(c).toMatchObject({ stage: 'scene_code', attempt: n });
        // Counted at the claim, before the attempt ends.
        expect((await readJob(t.pool, job.id))!.attemptsAtStage).toBe(n);
        if (ends[n - 1] === 'fail') {
          const r = await failAttempt(t.pool, {
            jobId: job.id, fence: c!.fence, stage: 'scene_code', error: `attempt ${n} broke`, now: clock.now(),
            cost: { provider: 'fake', unit: 'tokens', unitsUsed: 5, costMicros: usd(3) },
          });
          expect(r).toMatchObject({ ok: true, jobFailed: n === 3 });
        } else {
          clock.advance(61);
          const e = await expireLeases(t.pool, { now: clock.now() }, config);
          expect(n === 3 ? e.failed : e.requeued).toContain(job.id);
        }
        if (n < 3) {
          // The stage's reservation stays open across attempts (REQ-TECH-23).
          expect(await openReservedCredits(t.pool, job.id)).toBe(40);
          expect((await readJob(t.pool, job.id))!.state).toBe('queued');
        }
      }

      const j = await readJob(t.pool, job.id);
      expect(j).toMatchObject({ state: 'failed', stage: 'scene_code', attemptsAtStage: 3, leaseHolder: null });
      // The creator reads a fixed sentence, never the worker's error text (REQ-TECH-45).
    expect(j).toMatchObject({ endCode: 'attempts_exhausted', endReason: FAILURE_REASONS.attempts_exhausted });
    expect(j!.endReason).not.toMatch(/broke/);
      // REQ-TECH-25: nothing of the job stays against the cap; history kept.
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
      expect(await openReservedCredits(t.pool, job.id)).toBe(0);
      expect((await getSpendVsCap(t.pool, { channelId })).autopilot).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
      const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [job.id]);
      expect(alerts.rows).toEqual([{ kind: 'job_failed' }]);
      const detail = await t.pool.query(`select detail from alerts where job_id = $1`, [job.id]);
      expect(detail.rows[0].detail).toMatchObject({ stage: 'scene_code', code: 'attempts_exhausted' });
      // Failed attempts' provider costs are ViralFarm's: in the cost log, not the ledger.
      const fails = ends.filter((e) => e === 'fail').length;
      const log = await t.pool.query(`select count(*)::int as n from cost_log where job_id = $1 and stage = 'scene_code' and borne_by = 'viralfarm'`, [job.id]);
      expect(log.rows[0].n).toBe(fails);

      // No fourth claim: not by the code, and not by the database.
      clock.advance(3600);
      expect(await claim(clock, job.id)).toBeNull();
      await expect(
        t.pool.query(`insert into job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, 'scene_code', 4, 100, 'x', now())`, [job.id]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  }

  it('an attempt refused for lack of budget is not counted; the job shows it is blocked and holds no worker', async () => {
    const clock = new FakeClock();
    // Cap 40: screening is free, the timeline spends 6, so 34 remain, and scene_code's worst case is 40.
    const { job, channelId } = await jobAtSceneCode(clock, 40);
    expect(await claim(clock, job.id)).toBeNull();
    const j = await readJob(t.pool, job.id);
    expect(j).toMatchObject({ state: 'queued', stage: 'scene_code', attemptsAtStage: 0, leaseHolder: null, blocked: { shortfallCredits: 6 } });
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
    // It stays blocked (no busy retry) until unblocked, e.g. after the creator raises the cap.
    expect(await claim(clock, job.id)).toBeNull();
    await t.pool.query(`update budget_caps set cap_credits = 100 where channel_id = $1 and kind = 'autopilot'`, [channelId]);
    expect(await unblockJobs(t.pool, { channelId })).toBe(1);
    expect((await readJob(t.pool, job.id))!.blocked).toBeNull();
    expect(await claim(clock, job.id)).toMatchObject({ stage: 'scene_code', attempt: 1 });
  });
});
