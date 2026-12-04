// REQ-PROD-50: each stage is attempted at most 3 times. After the third failure the job stops, the
// creator sees a clear failure state, everything the job recorded against the cap is released, and
// the team is alerted. No 4th attempt. Library level, with a fake worker whose render always fails.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, type WorkerLog, jobRecordedCredits } from './helpers/jobs-db';
import { readJob, loadJobsConfig, FAILURE_REASONS } from '../lib/jobs';
import { getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('prod50')));
afterAll(async () => t?.drop());

describe('REQ-PROD-50 at most three attempts per stage', () => {
  it('the maximum is fixed at 3, not configurable', () => {
    expect(loadJobsConfig({}).maxAttempts).toBe(3);
    expect(loadJobsConfig({ MAX_ATTEMPTS: '10' } as Record<string, string>).maxAttempts).toBe(3);
  });

  it('a stage failing 3 times stops the job, shows a failure state, releases all its spend, alerts; no 4th attempt', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 1 });
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const log: WorkerLog = { ran: [] };

    // A worker loop that would retry forever if allowed.
    for (let i = 0; i < 30; i++) {
      const { claim } = await workerStep(t.pool, {
        workerId: `w${i}`, clock, config, log, onlyJobId: job.id,
        behaviour: (stage) => (stage === 'render' ? { do: 'fail' } : { do: 'finish', costCredits: 12 }),
      });
      if (!claim) break;
      clock.advance(10);
    }

    expect(log.ran.filter((r) => r.stage === 'render').map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(log.ran.some((r) => r.stage === 'check')).toBe(false);
    const j = await readJob(t.pool, job.id);
    expect(j).toMatchObject({ state: 'failed', stage: 'render', attemptsAtStage: 3 });
    expect(j!.endReason).toBe(FAILURE_REASONS.attempts_exhausted);
    // timeline, scene_code and voice had been charged 12 each; all taken back, history kept.
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    const kinds = await t.pool.query(`select kind, count(*)::int as n from ledger_entries where job_id = $1 group by kind order by kind`, [job.id]);
    expect(kinds.rows).toEqual([{ kind: 'release', n: 3 }, { kind: 'spend', n: 3 }]);
    expect((await getSpendVsCap(t.pool, { channelId: C.channelIds[0] })).autopilot).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
    const alerts = await t.pool.query(`select kind, detail from alerts where job_id = $1`, [job.id]);
    expect(alerts.rows).toHaveLength(1);
    expect(alerts.rows[0]).toMatchObject({ kind: 'job_failed', detail: { stage: 'render' } });
    // The failed job frees its slot: another job of the creator can run.
    const next = await newJob(t.pool, C.channelIds[0], clock);
    expect((await workerStep(t.pool, { workerId: 'n', clock, config, behaviour: () => ({ do: 'stall' }) })).claim?.jobId).toBe(next.id);
  });
});
