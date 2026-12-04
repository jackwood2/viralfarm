// REQ-TECH-50: in the manual flow a job stops in waiting_approval after the timeline stage and holds
// no worker and no lease. Approval (with the edited timeline) makes the next stage claimable; a
// discard ends the job with only the timeline's spend recorded (REQ-PROD-20). In the autopilot flow
// the job passes straight through. (REQ-PROD-19: no generation spend before approval.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, workerStep, jobRecordedCredits, openReservedCredits } from './helpers/jobs-db';
import { claimNextStage, readJob, approveTimeline, discardTimeline } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech50')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ maxConcurrentJobs: 10 });
const finish = () => ({ do: 'finish' as const, costCredits: 4 });

async function manualJobAtApproval(clock: FakeClock) {
  const C = await makeCreator(t.pool, { manualCap: 10_000 });
  const job = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
  for (let i = 0; i < 2; i++) await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: finish });
  return { job, C };
}

describe('REQ-TECH-50 the wait for the creator\'s approval', () => {
  it('a manual job waits after the timeline with no lease held, and nothing beyond the timeline is spent or reserved', async () => {
    const clock = new FakeClock();
    const { job } = await manualJobAtApproval(clock);
    const j = await readJob(t.pool, job.id);
    expect(j).toMatchObject({ state: 'waiting_approval', stage: 'approval', leaseHolder: null, leaseExpiresAt: null });
    expect(j!.results.timeline).toBeDefined();
    clock.advance(3600);
    expect(await claimNextStage(t.pool, { workerId: 'x', now: clock.now(), worstCaseMicros: flatWorstCase() }, config)).toBeNull();
    // REQ-PROD-19: only the timeline is charged; no reservation for any generation stage.
    const entries = await t.pool.query(`select stage from ledger_entries where job_id = $1`, [job.id]);
    expect(entries.rows).toEqual([{ stage: 'timeline' }]);
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
  });

  it('approval with the edited timeline makes the next stage claimable', async () => {
    const clock = new FakeClock();
    const { job, C } = await manualJobAtApproval(clock);
    const r = await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: `jobs/${job.id}/timeline/approved.json`, creatorId: C.creatorId });
    expect(r).toMatchObject({ ok: true, job: { state: 'queued', stage: 'scene_code', approvedTimelineRef: `jobs/${job.id}/timeline/approved.json` } });
    const c = await claimNextStage(t.pool, { workerId: 'x', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    expect(c).toMatchObject({ stage: 'scene_code', attempt: 1 });
    // Approving again is refused.
    expect(await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'again', creatorId: C.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_approval' });
  });

  it('approval or discard without the creator, or by another creator, is refused', async () => {
    const clock = new FakeClock();
    const { job } = await manualJobAtApproval(clock);
    const other = await makeCreator(t.pool, {});
    expect(await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'x', creatorId: other.creatorId })).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'x' } as never)).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await discardTimeline(t.pool, { jobId: job.id } as never)).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await discardTimeline(t.pool, { jobId: job.id, creatorId: other.creatorId })).toMatchObject({ ok: false, reason: 'not_found' });
    expect((await readJob(t.pool, job.id))!.state).toBe('waiting_approval');
  });

  it('discard ends the job with only the timeline\'s spend recorded', async () => {
    const clock = new FakeClock();
    const { job, C } = await manualJobAtApproval(clock);
    const r = await discardTimeline(t.pool, { jobId: job.id, creatorId: C.creatorId });
    expect(r).toMatchObject({ ok: true, job: { state: 'done', stage: null } });
    expect(r.ok && r.job.discardedAt).toBeInstanceOf(Date);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(4);
    const entries = await t.pool.query(`select stage, kind from ledger_entries where job_id = $1`, [job.id]);
    expect(entries.rows).toEqual([{ stage: 'timeline', kind: 'spend' }]);
    expect(await claimNextStage(t.pool, { workerId: 'x', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config)).toBeNull();
  });

  it('approval racing discard on two connections: exactly one wins', async () => {
    for (let i = 0; i < 8; i++) {
      const clock = new FakeClock();
      const { job, C } = await manualJobAtApproval(clock);
      const conns: pg.Client[] = [await t.connect(), await t.connect()];
      try {
        const [a, d] = await allAtOnce(2, async (k, ready) => {
          await ready;
          return k === 0
            ? approveTimeline(conns[0], { jobId: job.id, approvedTimelineRef: 'edited', creatorId: C.creatorId })
            : discardTimeline(conns[1], { jobId: job.id, creatorId: C.creatorId });
        });
        expect([a.ok, d.ok].filter(Boolean)).toHaveLength(1);
        const j = await readJob(t.pool, job.id);
        if (a.ok) expect(j).toMatchObject({ state: 'queued', stage: 'scene_code', discardedAt: null });
        else expect(j).toMatchObject({ state: 'done', approvedTimelineRef: null });
      } finally {
        await Promise.all(conns.map((c) => c.end()));
      }
    }
  });

  it('an autopilot job does not wait', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock, { flow: 'autopilot' });
    for (let i = 0; i < 2; i++) await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: finish });
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', stage: 'scene_code' });
    const c = await claimNextStage(t.pool, { workerId: 'x', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    expect(c).toMatchObject({ stage: 'scene_code' });
  });
});
