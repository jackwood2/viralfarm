// REQ-TECH-51: a model's refusal is told apart from a failure: it is not retried, the job becomes
// refused, REQ-TECH-25 runs, and the reason is stored for the creator to read.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, workerStep, usd, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, reportRefusal, readJob } from '../lib/jobs';
import { getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech51')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ maxConcurrentJobs: 10 });

describe('REQ-TECH-51 a refusal ends the job', () => {
  it('a refusal at a later stage ends the job as refused on the first attempt, reason stored, nothing left against the cap', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock);
    // screen, timeline, scene_code finish and are charged.
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 8 }) });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(16);

    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    expect(c).toMatchObject({ stage: 'voice', attempt: 1 });
    const r = await reportRefusal(t.pool, {
      jobId: job.id, fence: c!.fence, stage: 'voice', reason: 'The voice provider declined this script.', now: clock.now(),
      cost: { provider: 'tts', unit: 'characters', unitsUsed: 0, costMicros: usd(1) },
    });
    expect(r).toMatchObject({ ok: true, job: { state: 'refused', endReason: 'The voice provider declined this script.', attemptsAtStage: 1 } });

    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
    expect((await getSpendVsCap(t.pool, { channelId: C.channelIds[0] })).autopilot).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
    // The refused call's cost is ViralFarm's.
    const log = await t.pool.query(`select borne_by from cost_log where job_id = $1 and stage = 'voice'`, [job.id]);
    expect(log.rows).toEqual([{ borne_by: 'viralfarm' }]);
    // Not retried; and no failure alert (a refusal is not a failure).
    clock.advance(3600);
    expect(await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config)).toBeNull();
    const att = await t.pool.query(`select outcome from job_attempts where job_id = $1 and stage = 'voice'`, [job.id]);
    expect(att.rows).toEqual([{ outcome: 'refused' }]);
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1 and kind = 'job_failed'`, [job.id]);
    expect(alerts.rows).toEqual([]);
  });

  it('a refusal at screening: the idea never reaches the timeline stage, and the creator pays nothing', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const { outcome } = await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'refuse', reason: 'Not something we make.' }) });
    expect(outcome).toMatchObject({ ok: true });
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'refused', stage: 'screen', endReason: 'Not something we make.' });
    const stages = await t.pool.query(`select stage from job_stages where job_id = $1`, [job.id]);
    expect(stages.rows).toEqual([{ stage: 'screen' }]);
    const res = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1`, [job.id]);
    expect(res.rows[0].n).toBe(0);
  });

  it('a stale worker cannot report a refusal', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    clock.advance(61);
    expect(await reportRefusal(t.pool, { jobId: job.id, fence: c!.fence, stage: 'screen', reason: 'late', now: clock.now() })).toMatchObject({ ok: false, reason: 'not_current' });
    expect((await readJob(t.pool, job.id))!.state).toBe('running');
  });
});
