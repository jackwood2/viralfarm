// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): revisions (REQ-PROD-54, the
// jobs Implementer's reading in DECISIONS-PENDING 37) through createJob, readJob's revisionBase and the
// database's move rules; and whether a revision's stage list skips the approval REQ-PROD-19 requires.
//
// Tests named FAULT fail now; the others pass and stay as coverage.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, runToEnd, flatWorstCase, type WorkerLog } from './helpers/jobs-db';
import { createJob, readJob, claimNextStage, approveTimeline, discardTimeline, failAttempt, reportRefusal, type Job } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v2revisions')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5 });

async function doneJob(flow: 'manual' | 'autopilot', C?: Awaited<ReturnType<typeof makeCreator>>) {
  C ??= await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000, activePlan: true });
  const clock = new FakeClock();
  const job = await newJob(t.pool, C.channelIds[0], clock, { flow });
  await runToEnd(t.pool, job.id, clock, config);
  if (flow === 'manual') {
    expect((await readJob(t.pool, job.id))!.state).toBe('waiting_approval');
    expect((await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'approved.json', creatorId: C.creatorId })).ok).toBe(true);
    await runToEnd(t.pool, job.id, clock, config);
  }
  expect((await readJob(t.pool, job.id))!.state).toBe('done');
  return { job: (await readJob(t.pool, job.id)) as Job, C, clock };
}

const revise = (prev: Job, creatorId: string, over: Partial<{ flow: 'manual' | 'autopilot'; channelId: string; projectId: string }> = {}) =>
  createJob(t.pool, {
    kind: 'revision', revisionOf: prev.id, creatorId, channelId: over.channelId ?? prev.channelId,
    projectId: over.projectId ?? prev.projectId, flow: over.flow ?? prev.flow,
  });

describe('verify2: who and what can be revised', () => {
  it('another creator\'s job, a job on another channel or project, and a failed, refused, discarded or unfinished job cannot be revised', async () => {
    const { job, C } = await doneJob('autopilot');
    const stranger = await makeCreator(t.pool, { autopilotCap: 1000, channels: 1 });
    await expect(revise(job, stranger.creatorId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(revise(job, stranger.creatorId, { channelId: stranger.channelIds[0] })).rejects.toMatchObject({ code: 'not_found' });
    const second = await t.pool.query(`insert into channels (creator_id) values ($1) returning id`, [C.creatorId]);
    await expect(revise(job, C.creatorId, { channelId: second.rows[0].id })).rejects.toMatchObject({ code: 'invalid' });
    await expect(revise(job, C.creatorId, { projectId: randomUUID() })).rejects.toMatchObject({ code: 'invalid' });

    const clock = new FakeClock();
    const failed = await newJob(t.pool, C.channelIds[0], clock);
    for (let i = 0; i < 3; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: failed.id }, config);
      await failAttempt(t.pool, { jobId: failed.id, fence: c!.fence, stage: c!.stage, error: 'e', now: clock.now() }, config);
    }
    const refused = await newJob(t.pool, C.channelIds[0], clock);
    const rc = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: refused.id }, config);
    await reportRefusal(t.pool, { jobId: refused.id, fence: rc!.fence, stage: rc!.stage, reason: 'no', now: clock.now() });
    const discarded = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
    await runToEnd(t.pool, discarded.id, clock, config);
    await discardTimeline(t.pool, { jobId: discarded.id, creatorId: C.creatorId });
    const running = await newJob(t.pool, C.channelIds[0], clock);
    for (const j of [failed, refused, discarded, running]) {
      const cur = (await readJob(t.pool, j.id))!;
      await expect(revise(cur, C.creatorId), `${cur.state}${cur.discardedAt ? ' (discarded)' : ''}`).rejects.toMatchObject({ code: 'invalid' });
    }
  });

  it('a revision runs screen, scene_code, voice, render, check; the database refuses it a timeline or an approval stage', async () => {
    const { job, C, clock } = await doneJob('manual');
    const rev = await revise(job, C.creatorId);
    const log: WorkerLog = { ran: [] };
    await runToEnd(t.pool, rev.id, clock, config, log);
    expect(log.ran.map((r) => r.stage)).toEqual(['screen', 'scene_code', 'voice', 'render', 'check']);
    expect((await readJob(t.pool, rev.id))!.state).toBe('done');
    const r2 = await revise(job, C.creatorId);
    await expect(t.pool.query(`update jobs set stage = 'timeline' where id = $1`, [r2.id])).rejects.toMatchObject({ code: '23514' });
    await expect(t.pool.query(`update jobs set state = 'waiting_approval', stage = 'approval' where id = $1`, [r2.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('a revision of a first job starts from that job\'s saved results, its timeline among them', async () => {
    for (const flow of ['manual', 'autopilot'] as const) {
      const { job, C } = await doneJob(flow);
      const rev = await revise(job, C.creatorId);
      const base = (await readJob(t.pool, rev.id))!.revisionBase!;
      expect(base.jobId).toBe(job.id);
      expect(Object.keys(base.results).sort(), flow).toEqual(['check', 'render', 'scene_code', 'screen', 'timeline', 'voice']);
      expect(base.approvedTimelineRef, flow).toBe(flow === 'manual' ? 'approved.json' : null);
    }
  });

  it('FAULT: a revision of a revision of an autopilot video cannot find the timeline it should start from (REQ-PROD-54: "resumes from its saved files")', async () => {
    const { job, C, clock } = await doneJob('autopilot');
    const r1 = await revise(job, C.creatorId);
    await runToEnd(t.pool, r1.id, clock, config);
    const r1done = (await readJob(t.pool, r1.id))!;
    expect(r1done.state).toBe('done');
    const r2 = await revise(r1done, C.creatorId);
    const base = (await readJob(t.pool, r2.id))!.revisionBase!;
    const timeline = base.results.timeline?.resultRef ?? base.approvedTimelineRef;
    console.log('[jobs-verify2] revision of a revision (autopilot):', JSON.stringify({ results: Object.keys(base.results), approvedTimelineRef: base.approvedTimelineRef }));
    expect(timeline, 'the timeline every later stage is built from').toBe(job.results.timeline!.resultRef);
  });

  it('FAULT (REQ-PROD-19): a manual-flow revision of an autopilot video reaches generation, charged to the manual cap, with no timeline the creator ever approved', async () => {
    const { job, C, clock } = await doneJob('autopilot');
    const rev = await createJob(t.pool, { kind: 'revision', revisionOf: job.id, creatorId: C.creatorId, channelId: job.channelId, projectId: job.projectId, flow: 'manual' })
      .then((j) => j, (e) => e as Error);
    if (rev instanceof Error) return; // refused at creation: acceptable
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: rev.id, behaviour: () => ({ do: 'finish' }) }); // screen
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: rev.id }, config);
    const r = (await readJob(t.pool, rev.id))!;
    const reserved = await t.pool.query(
      `select b.kind from reservations r join budget_caps b on b.id = r.cap_id where r.job_id = $1 and r.stage = 'scene_code'`, [rev.id]);
    console.log('[jobs-verify2] manual revision of autopilot video:', JSON.stringify({ claimed: c?.stage, cap: reserved.rows, approved: r.revisionBase?.approvedTimelineRef }));
    expect(
      { generationClaimed: c?.stage === 'scene_code', approvedTimeline: r.revisionBase?.approvedTimelineRef ?? null },
      'manual-flow generation spend needs a timeline the creator approved',
    ).not.toEqual({ generationClaimed: true, approvedTimeline: null });
  });

  it('the database does not check revisions: a revision of a failed job, or of another creator\'s job on the same project id, can be inserted directly (recorded, not a row\'s requirement)', async () => {
    const A = await makeCreator(t.pool, { autopilotCap: 1000 });
    const clock = new FakeClock();
    const failed = await newJob(t.pool, A.channelIds[0], clock);
    for (let i = 0; i < 3; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: failed.id }, config);
      await failAttempt(t.pool, { jobId: failed.id, fence: c!.fence, stage: c!.stage, error: 'e', now: clock.now() }, config);
    }
    const B = await makeCreator(t.pool, { autopilotCap: 1000 });
    const ins = await t.pool.query(
      `insert into jobs (creator_id, channel_id, project_id, kind, revision_of, flow, stage) values ($1, $2, $3, 'revision', $4, 'autopilot', 'screen') returning id`,
      [B.creatorId, B.channelIds[0], failed.projectId, failed.id],
    );
    expect(ins.rows.length).toBe(1);
  });
});
