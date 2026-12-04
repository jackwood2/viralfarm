// REQ-TECH-45: a job record holds its creator, channel and project; first generation or revision;
// manual or autopilot flow (which decides the cap); its current stage; its state; the attempts at
// the current stage; who holds it and until when; and for each finished stage where its saved
// result is. A state changes only along a defined set of moves; any other change is refused by the
// code and by the database. (Also: the creator reads only its own jobs and writes none directly.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, type LedgerTestDb, type CreatorFixture } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, runToEnd, flatWorstCase } from './helpers/jobs-db';
import {
  createJob, readJob, claimNextStage, finishStage, approveTimeline, discardTimeline, reportRefusal, failAttempt,
  sweepStaleJobs, JobsError,
} from '../lib/jobs';
import { ledgerTestConfig } from './helpers/ledger-db';

let t: LedgerTestDb;
let A: CreatorFixture;
let B: CreatorFixture;
const clock = new FakeClock();
const config = jobsTestConfig({ maxConcurrentJobs: 100 });

beforeAll(async () => {
  t = await createLedgerTestDb('tech45');
  A = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000 });
  B = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000 });
});
afterAll(async () => t?.drop());

const finishAll = () => ({ do: 'finish' as const });

async function stateOf(id: string) {
  return (await t.pool.query(`select state, stage from jobs where id = $1`, [id])).rows[0];
}

describe('REQ-TECH-45 the job record and its allowed moves', () => {
  it('a job record carries every listed field', async () => {
    const projectId = randomUUID();
    const job = await createJob(t.pool, { channelId: A.channelIds[0], projectId, flow: 'manual', kind: 'first', now: clock.now() });
    expect(job).toMatchObject({
      creatorId: A.creatorId, channelId: A.channelIds[0], projectId, kind: 'first', revisionOf: null,
      flow: 'manual', capKind: 'manual', stage: 'screen', state: 'queued', attemptsAtStage: 0,
      leaseHolder: null, leaseExpiresAt: null, results: {}, endReason: null, blocked: null,
    });

    const claim = await claimNextStage(t.pool, { workerId: 'w1', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    expect(claim).not.toBeNull();
    const held = await readJob(t.pool, job.id);
    expect(held).toMatchObject({ state: 'running', stage: 'screen', attemptsAtStage: 1, leaseHolder: 'w1' });
    expect(held!.leaseExpiresAt!.getTime()).toBe(clock.now().getTime() + 60_000);

    await finishStage(t.pool, {
      jobId: job.id, fence: claim!.fence, stage: 'screen', resultRef: 'jobs/x/screen/attempt-1', now: clock.now(),
      cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: 100 },
    });
    const after = await readJob(t.pool, job.id);
    expect(after).toMatchObject({ state: 'queued', stage: 'timeline', attemptsAtStage: 0, leaseHolder: null });
    expect(after!.results.screen).toMatchObject({ resultRef: 'jobs/x/screen/attempt-1', attempt: 1 });

    // A revision (REQ-PROD-54): a new job on the same project, of the creator's own finished video,
    // starting from its saved results. Not of an unfinished job, another project, or someone else's.
    const rv = (over: Record<string, unknown>) =>
      createJob(t.pool, { channelId: A.channelIds[0], projectId, flow: 'autopilot', kind: 'revision', revisionOf: job.id, creatorId: A.creatorId, ...over } as never);
    await expect(rv({})).rejects.toMatchObject({ code: 'invalid' }); // job is not done yet
    await expect(rv({ kind: 'revision', revisionOf: undefined })).rejects.toBeInstanceOf(JobsError);
    await runToEnd(t.pool, job.id, clock, config);
    const j = await readJob(t.pool, job.id);
    if (j!.state === 'waiting_approval') {
      await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'jobs/x/approved.json', creatorId: A.creatorId });
      await runToEnd(t.pool, job.id, clock, config);
    }
    expect((await readJob(t.pool, job.id))!.state).toBe('done');
    await expect(rv({ projectId: randomUUID() })).rejects.toBeInstanceOf(JobsError);
    await expect(rv({ creatorId: B.creatorId })).rejects.toMatchObject({ code: 'not_found' });
    const rev = await rv({});
    expect(rev).toMatchObject({ kind: 'revision', revisionOf: job.id, flow: 'autopilot', capKind: 'autopilot', stage: 'screen' });
    expect(rev.revisionBase).toMatchObject({ jobId: job.id, approvedTimelineRef: 'jobs/x/approved.json' });
    expect(Object.keys(rev.revisionBase!.results).sort()).toEqual(['check', 'render', 'scene_code', 'screen', 'timeline', 'voice']);
    // A revision screens its text, then re-runs scene code, voice, render and check: no new timeline, no wait.
    const log = { ran: [] as { jobId: string; stage: string; attempt: number }[] };
    await runToEnd(t.pool, rev.id, clock, config, log as never);
    expect(log.ran.map((r) => r.stage)).toEqual(['screen', 'scene_code', 'voice', 'render', 'check']);
    expect((await readJob(t.pool, rev.id))!.state).toBe('done');
  });

  it('each allowed move succeeds', async () => {
    const ch = A.channelIds[0];
    // queued -> running -> queued -> ... -> running -> waiting_approval -> queued -> ... -> done
    const m = await newJob(t.pool, ch, clock, { flow: 'manual' });
    const seen: string[] = [(await stateOf(m.id)).state];
    for (let i = 0; i < 2; i++) {
      await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: m.id, behaviour: finishAll });
      seen.push((await stateOf(m.id)).state);
    }
    expect(seen).toEqual(['queued', 'queued', 'waiting_approval']);
    expect((await approveTimeline(t.pool, { jobId: m.id, approvedTimelineRef: 'jobs/m/approved.json', creatorId: A.creatorId })).ok).toBe(true);
    expect(await stateOf(m.id)).toEqual({ state: 'queued', stage: 'scene_code' });
    await runToEnd(t.pool, m.id, clock, config);
    expect(await stateOf(m.id)).toEqual({ state: 'done', stage: null });

    // waiting_approval -> done (discard)
    const d = await newJob(t.pool, ch, clock, { flow: 'manual' });
    await runToEnd(t.pool, d.id, clock, config);
    expect((await stateOf(d.id)).state).toBe('waiting_approval');
    expect((await discardTimeline(t.pool, { jobId: d.id, creatorId: A.creatorId })).ok).toBe(true);
    expect((await stateOf(d.id)).state).toBe('done');

    // running -> refused
    const r = await newJob(t.pool, ch, clock);
    const rc = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: r.id }, config);
    await reportRefusal(t.pool, { jobId: r.id, fence: rc!.fence, stage: rc!.stage, reason: 'not allowed', now: clock.now() });
    expect((await stateOf(r.id)).state).toBe('refused');

    // running -> failed (third failed attempt)
    const f = await newJob(t.pool, ch, clock);
    for (let i = 0; i < 3; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: f.id }, config);
      await failAttempt(t.pool, { jobId: f.id, fence: c!.fence, stage: c!.stage, error: 'boom', now: clock.now() });
    }
    expect((await stateOf(f.id)).state).toBe('failed');

    // queued -> failed and waiting_approval -> failed: the stuck-reservation backstop (REQ-TECH-26)
    const q = await newJob(t.pool, ch, clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: q.id, behaviour: finishAll }); // screen
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: q.id, behaviour: () => ({ do: 'fail' }) }); // timeline reserved, attempt failed
    expect((await stateOf(q.id)).state).toBe('queued');
    const swept = await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 7 * 3600_000) }, ledgerTestConfig({ reservationMaxAgeSeconds: 6 * 3600 }));
    expect(swept.failedJobs).toContain(q.id);
    expect(await readJob(t.pool, q.id)).toMatchObject({ state: 'failed', endReason: expect.stringMatching(/stuck/) });
  });

  it('a disallowed move is refused by the code', async () => {
    const ch = A.channelIds[0];
    const done = await newJob(t.pool, ch, clock);
    await runToEnd(t.pool, done.id, clock, config);
    expect((await stateOf(done.id)).state).toBe('done');
    // done -> running: no claim takes it
    expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: done.id }, config)).toBeNull();
    // done -> queued (approve), done -> done (discard): refused
    expect(await approveTimeline(t.pool, { jobId: done.id, approvedTimelineRef: 'x', creatorId: A.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_approval' });
    expect(await discardTimeline(t.pool, { jobId: done.id, creatorId: A.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_approval' });
    // queued -> waiting_approval / refused by a worker with no claim: refused
    const q = await newJob(t.pool, ch, clock);
    expect(await approveTimeline(t.pool, { jobId: q.id, approvedTimelineRef: 'x', creatorId: A.creatorId })).toMatchObject({ ok: false });
    expect(await reportRefusal(t.pool, { jobId: q.id, fence: 0, stage: 'screen', reason: 'x', now: clock.now() })).toMatchObject({ ok: false, reason: 'not_current' });
    expect((await stateOf(q.id)).state).toBe('queued');
  });

  it('a disallowed move is refused by the database', async () => {
    const ch = A.channelIds[0];
    const done = await newJob(t.pool, ch, clock);
    await runToEnd(t.pool, done.id, clock, config);
    const q = await newJob(t.pool, ch, clock);
    const bad: [string, string][] = [
      [`update jobs set state = 'running', fence = fence + 1, lease_holder = 'x', lease_expires_at = now() where id = $1`, done.id],
      [`update jobs set state = 'queued', stage = 'check' where id = $1`, done.id],
      [`update jobs set state = 'done', stage = null where id = $1`, q.id],
      [`update jobs set state = 'waiting_approval', stage = 'approval' where id = $1`, q.id],
      [`update jobs set state = 'refused', end_reason = 'x' where id = $1`, q.id],
      [`update jobs set state = 'running', lease_holder = 'x', lease_expires_at = now() where id = $1`, q.id], // fence not bumped
      [`update jobs set channel_id = channel_id, flow = 'manual' where id = $1`, q.id],
      [`update jobs set stage = 'screen' where id = (select job_id from job_stages where stage = 'timeline' and job_id = $1)`, done.id],
    ];
    for (const [sql, id] of bad) {
      await expect(t.pool.query(sql, [id]), sql).rejects.toMatchObject({ code: '23514' });
    }
    // A job cannot be created anywhere but at the start.
    await expect(
      t.pool.query(
        `insert into jobs (creator_id, channel_id, project_id, kind, flow, stage, state, lease_holder, lease_expires_at, fence)
         values ($1, $2, gen_random_uuid(), 'first', 'manual', 'render', 'running', 'x', now(), 1)`,
        [A.creatorId, ch],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // A finished stage's saved result never changes.
    await expect(t.pool.query(`update job_stages set result_ref = 'other' where job_id = $1 and stage = 'render'`, [done.id]))
      .rejects.toMatchObject({ code: '23514' });
    expect(await stateOf(done.id)).toEqual({ state: 'done', stage: null });
    expect(await stateOf(q.id)).toEqual({ state: 'queued', stage: 'screen' });
  });

  it('the database refuses direct SQL that skips a stage or the approval, ends without results, or forges a result', async () => {
    const ch = A.channelIds[0];
    const refused = (sql: string, params: unknown[]) => t.pool.query(sql, params).then(() => 'accepted', (e) => e.code);
    // A manual job running its timeline, with the timeline finished as finishStage would record it.
    const m = await newJob(t.pool, ch, clock, { flow: 'manual' });
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: m.id, behaviour: finishAll });
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: m.id }, config);
    // Moving on before the timeline's result is saved:
    expect(await refused(`update jobs set state = 'waiting_approval', stage = 'approval', lease_holder = null, lease_expires_at = null where id = $1`, [m.id])).toBe('23514');
    await t.pool.query(`update job_stages set result_ref = 'r', finished_attempt = 1, finished_at = now(), actual_cost_micros = 0 where job_id = $1 and stage = 'timeline'`, [m.id]);
    // Skipping the approval:
    expect(await refused(`update jobs set state = 'queued', stage = 'scene_code', lease_holder = null, lease_expires_at = null where id = $1`, [m.id])).toBe('23514');
    // The right move is accepted; leaving the approval needs the approved timeline.
    expect(await refused(`update jobs set state = 'waiting_approval', stage = 'approval', lease_holder = null, lease_expires_at = null where id = $1`, [m.id])).toBe('accepted');
    expect(await refused(`update jobs set state = 'queued', stage = 'scene_code' where id = $1`, [m.id])).toBe('23514');
    void c;
    // Jumping stages, ending done without the check's result, forging a finished result:
    const j = await newJob(t.pool, ch, clock);
    expect(await refused(`update jobs set stage = 'render' where id = $1`, [j.id])).toBe('23514');
    await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: j.id }, config);
    expect(await refused(`update jobs set state = 'done', stage = null, lease_holder = null, lease_expires_at = null where id = $1`, [j.id])).toBe('23514');
    expect(await refused(`insert into job_stages (job_id, stage, first_claimed_at, result_ref, finished_attempt, finished_at, actual_cost_micros) values ($1, 'render', now(), 'forged', 1, now(), 0)`, [j.id])).toBe('23514');
    expect(await refused(`insert into job_stages (job_id, stage, first_claimed_at) values ($1, 'render', now())`, [j.id])).toBe('23514');
    // A failure's text for the creator is one of the fixed sentences.
    expect(await refused(`update jobs set state = 'failed', end_code = 'attempts_exhausted', end_reason = 'ENOENT /srv/x', lease_holder = null, lease_expires_at = null where id = $1`, [j.id])).toBe('23514');
  });

  it('a creator session reads only its own jobs and stage records, and writes none', async () => {
    const ja = await newJob(t.pool, A.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: ja.id, behaviour: finishAll });
    const jb = await newJob(t.pool, B.channelIds[0], clock);
    const session: pg.Client = await t.connect();
    try {
      const as = async <T>(userId: string, fn: () => Promise<T>) => {
        await session.query('begin');
        try {
          await session.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
          await session.query('set local role authenticated');
          return await fn();
        } finally {
          await session.query('rollback');
        }
      };
      const mine = await as(A.userId, async () => (await session.query(`select id, creator_id from jobs`)).rows);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((r) => r.creator_id === A.creatorId)).toBe(true);
      expect(mine.map((r) => r.id)).toContain(ja.id);
      expect(mine.map((r) => r.id)).not.toContain(jb.id);
      const stages = await as(A.userId, async () => (await session.query(`select job_id from job_stages where job_id = $1`, [ja.id])).rows);
      expect(stages.length).toBe(1);
      expect(await as(B.userId, async () => (await session.query(`select * from job_stages where job_id = $1`, [ja.id])).rows)).toEqual([]);
      for (const stmt of [
        `update jobs set state = 'done', stage = null`,
        `delete from jobs`,
        `insert into jobs default values`,
        `update job_stages set result_ref = 'x'`,
        `select * from job_attempts`,
      ]) {
        await expect(as(A.userId, () => session.query(stmt)), stmt).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await session.end();
    }
  });
});
