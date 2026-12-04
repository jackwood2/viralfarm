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
  sweepStaleJobs, JobsError, FAILURE_REASONS,
} from '../lib/jobs';
import { ledgerTestConfig } from './helpers/ledger-db';
import { reserve, settle, stageOperationKey } from '../lib/ledger';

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
      createJob(t.pool, { channelId: A.channelIds[0], projectId, flow: 'manual', kind: 'revision', revisionOf: job.id, creatorId: A.creatorId, ...over } as never);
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
    // A revision keeps the flow of the video it revises (code and database).
    await expect(rv({ flow: 'autopilot' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      t.pool.query(`insert into jobs (creator_id, channel_id, project_id, kind, revision_of, flow) values ($1, $2, $3, 'revision', $4, 'autopilot')`,
        [A.creatorId, A.channelIds[0], projectId, job.id]),
    ).rejects.toMatchObject({ code: '23514' });
    const rev = await rv({});
    expect(rev).toMatchObject({ kind: 'revision', revisionOf: job.id, flow: 'manual', capKind: 'manual', stage: 'screen' });
    expect(rev.revisionBase).toMatchObject({ jobId: job.id, approvedTimelineRef: 'jobs/x/approved.json', timelineRef: 'jobs/x/approved.json' });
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
    // The trigger itself refuses a queued job ending refused (no claim, so no refusal can be reported).
    const q2 = await newJob(t.pool, ch, clock);
    expect(await refused(`update jobs set state = 'refused', end_code = 'refused', end_reason = 'x' where id = $1`, [q2.id])).toBe('23514');
    // A stage record is finished only while the job is running that stage: after a failed attempt
    // the job is queued and its unfinished stage record cannot be given a result.
    const f = await newJob(t.pool, ch, clock);
    const fc = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: f.id }, config);
    await failAttempt(t.pool, { jobId: f.id, fence: fc!.fence, stage: 'screen', error: 'e', now: clock.now() }, config);
    expect(await refused(`update job_stages set result_ref = 'r', finished_attempt = 1, finished_at = now(), actual_cost_micros = 0 where job_id = $1 and stage = 'screen'`, [f.id])).toBe('23514');
    // A failure's text for the creator is one of the fixed sentences.
    expect(await refused(`update jobs set state = 'failed', end_code = 'attempts_exhausted', end_reason = 'ENOENT /srv/x', lease_holder = null, lease_expires_at = null where id = $1`, [j.id])).toBe('23514');
  });

  it('nothing of a job is ever deleted or truncated, the owner included', async () => {
    const j = await newJob(t.pool, A.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: finishAll });
    for (const sql of [
      `delete from job_attempts where job_id = '${j.id}'`, `delete from job_stages where job_id = '${j.id}'`, `delete from jobs where id = '${j.id}'`,
      `truncate job_attempts`, `truncate job_stages cascade`, `truncate jobs cascade`, `delete from channels where id = '${A.channelIds[0]}'`,
    ]) {
      await expect(t.pool.query(sql), sql).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23503)$/) });
    }
    expect((await readJob(t.pool, j.id))!.results.screen).toBeDefined();
  });

  it('a revision of a revision starts from the timeline the video was generated from (autopilot and manual)', async () => {
    for (const flow of ['autopilot', 'manual'] as const) {
      const projectId = randomUUID();
      const first = await createJob(t.pool, { channelId: A.channelIds[0], projectId, flow, kind: 'first', now: clock.now() });
      await runToEnd(t.pool, first.id, clock, config);
      if (flow === 'manual') {
        await approveTimeline(t.pool, { jobId: first.id, approvedTimelineRef: 'edited.json', creatorId: A.creatorId });
        await runToEnd(t.pool, first.id, clock, config);
      }
      const f = (await readJob(t.pool, first.id))!;
      const r1 = await createJob(t.pool, { channelId: A.channelIds[0], projectId, flow, kind: 'revision', revisionOf: first.id, creatorId: A.creatorId });
      await runToEnd(t.pool, r1.id, clock, config);
      const r2 = await createJob(t.pool, { channelId: A.channelIds[0], projectId, flow, kind: 'revision', revisionOf: r1.id, creatorId: A.creatorId });
      const base = r2.revisionBase!;
      expect(base.jobId).toBe(r1.id);
      expect(base.results.timeline?.resultRef, flow).toBe(f.results.timeline!.resultRef);
      expect(base.timelineRef, flow).toBe(flow === 'manual' ? 'edited.json' : f.results.timeline!.resultRef);
    }
  });

  it('privileges under plain Postgres and both of Supabase\'s default-privilege set-ups: no API role holds anything beyond the minimum on the jobs objects', async () => {
    for (const setup of ['plain', 'legacy', 'current'] as const) {
      const db = setup === 'plain' ? t : await createLedgerTestDb(`tech45${setup}`, { supabaseDefaults: setup });
      try {
        const extra: string[] = [];
        for (const table of ['jobs', 'job_stages', 'job_attempts', 'job_events']) {
          for (const role of ['anon', 'authenticated', 'service_role']) {
            for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
              const { rows } = await db.pool.query(`select has_table_privilege($1, $2, $3) as ok`, [role, 'public.' + table, priv]);
              const allowed =
                (role === 'service_role' && (table === 'job_events' ? ['SELECT', 'INSERT'] : ['SELECT', 'INSERT', 'UPDATE']).includes(priv)) ||
                (role === 'authenticated' && priv === 'SELECT' && table !== 'job_attempts' && table !== 'job_events');
              if (rows[0].ok !== allowed) extra.push(`${setup} ${role} ${table} ${priv}=${rows[0].ok}`);
            }
          }
        }
        for (const seq of ['jobs_seq_seq', 'job_attempts_id_seq', 'job_events_id_seq']) {
          for (const role of ['anon', 'authenticated', 'service_role']) {
            for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
              const { rows } = await db.pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, 'public.' + seq, priv]);
              if (rows[0].ok) extra.push(`${setup} ${role} ${seq} ${priv}`);
            }
          }
        }
        const fns = await db.pool.query(
          `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'jobs_private'
             and (p.prosecdef or has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                  or has_function_privilege('service_role', p.oid, 'EXECUTE'))`,
        );
        for (const r of fns.rows) extra.push(`${setup} function ${r.proname}`);
        expect(extra).toEqual([]);
        // service_role still does its work through the library.
        const C = await makeCreator(db.pool, { autopilotCap: 1000 });
        const c = await db.connect();
        try {
          await c.query('begin');
          await c.query('set local role service_role');
          const job = await createJob(c, { channelId: C.channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' });
          expect(await claimNextStage(c, { workerId: 'w', worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config)).toMatchObject({ stage: 'screen' });
          await c.query('rollback');
        } finally {
          await c.end();
        }
      } finally {
        if (setup !== 'plain') await db.drop();
      }
    }
  });

  it('an ended job holds nothing: a reservation left open by a route outside lib/jobs is released by the sweep, a done job keeping its charges', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const j = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: finishAll }); // screen
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: () => ({ do: 'finish', costCredits: 7 }) }); // timeline: charged 7
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: j.id }, config);
    expect(c).toMatchObject({ stage: 'scene_code' });
    // Server code ends it directly, without the ledger.
    await t.pool.query(`update jobs set state = 'failed', end_code = 'internal', end_reason = $2, lease_holder = null, lease_expires_at = null where id = $1`, [j.id, FAILURE_REASONS.internal]);
    await sweepStaleJobs(t.pool, { now: clock.now() }, ledgerTestConfig());
    const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [j.id]);
    expect(open.rows[0].n).toBe(0);
    const sum = await t.pool.query(`select coalesce(sum(credits), 0)::int as s from ledger_entries where job_id = $1`, [j.id]);
    expect(sum.rows[0].s).toBe(0); // failed: contributes zero (REQ-TECH-25)
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [j.id]);
    expect(alerts.rows.map((r) => r.kind)).toContain('ended_job_held_budget');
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

  // Phase-3 Verifier's F6: the "waiting for budget" mark was unguarded, so a never-run job could be marked
  // and discarded 'done' by hand. The database now checks the mark against the stage and the ledger.
  describe('the database guards the wait-for-budget mark (REQ-TECH-55)', () => {
    // Phase-4 G1: a mark needs the refused reservation behind it, recorded in the same transaction
    // (job_budget_refusals). `withRefusal: false` tries the mark alone.
    const mark = async (id: string, requested: number, shortfall = 1, withRefusal = true) => {
      const c = await t.connect();
      try {
        await c.query('begin');
        if (withRefusal) {
          await c.query(
            `insert into job_budget_refusals (job_id, stage, requested_credits, period_start)
             values ($1, (select stage from jobs where id = $1), $2, date_trunc('month', now() at time zone 'UTC')::date)`,
            [id, requested],
          );
        }
        await c.query(
          `update jobs set blocked_at = now(), blocked_shortfall_credits = $3, blocked_cap_credits = 0, blocked_requested_credits = $2,
                  blocked_period = date_trunc('month', now() at time zone 'UTC')::date where id = $1`,
          [id, requested, shortfall],
        );
        await c.query('commit');
      } catch (e) {
        await c.query('rollback').catch(() => {});
        throw e;
      } finally {
        await c.end();
      }
    };
    const discard = (id: string) =>
      t.pool.query(
        `update jobs set state = 'done', stage = null, discarded_at = now(), blocked_at = null, blocked_shortfall_credits = null,
                blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null where id = $1`,
        [id],
      );
    /** A job with screening finished, at timeline, on a cap of `cap` credits (fresh creator). */
    async function atTimeline(cap: number) {
      const C = await makeCreator(t.pool, { autopilotCap: cap });
      const j = await newJob(t.pool, C.channelIds[0], clock);
      await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: finishAll });
      expect((await stateOf(j.id))).toEqual({ state: 'queued', stage: 'timeline' });
      return { C, j };
    }

    it('a never-run job (at screen) cannot be marked, so cannot be discarded', async () => {
      const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
      const q = await newJob(t.pool, C.channelIds[0], clock);
      await expect(mark(q.id, 1_000_000_000, 1)).rejects.toMatchObject({ code: '23514' });
      await expect(discard(q.id)).rejects.toMatchObject({ code: '23514' });
      expect(await stateOf(q.id)).toEqual({ state: 'queued', stage: 'screen' });
    });

    it('a mark asking for credits that fit what the cap has left is refused; one that does not fit is accepted', async () => {
      const { j } = await atTimeline(30);
      await expect(mark(j.id, 30, 1)).rejects.toMatchObject({ code: '23514' }); // 30 fits a cap of 30
      await expect(mark(j.id, 31, 2)).rejects.toMatchObject({ code: '23514' }); // short by 1, not 2
      await mark(j.id, 31, 1);
      expect((await readJob(t.pool, j.id))!.blocked).toMatchObject({ shortfallCredits: 1 });
    });

    // Phase-4 Verifier's G1: a mark alone (one UPDATE, no refusal behind it) is refused, and so is a mark resting on a
    // refusal recorded in an earlier transaction; the refusal is append-only and checked against the ledger itself.
    it('a mark with no refusal of its own transaction behind it is refused; a refusal is checked and kept', async () => {
      const { j } = await atTimeline(30);
      await expect(mark(j.id, 31, 1, false)).rejects.toMatchObject({ code: '23514' });
      // a refusal of credits that fit is refused itself
      await expect(t.pool.query(
        `insert into job_budget_refusals (job_id, stage, requested_credits, period_start) values ($1, 'timeline', 30, date_trunc('month', now() at time zone 'UTC')::date)`,
        [j.id],
      )).rejects.toMatchObject({ code: '23514' });
      // a refusal written in an earlier transaction does not carry a later mark
      await t.pool.query(
        `insert into job_budget_refusals (job_id, stage, requested_credits, period_start) values ($1, 'timeline', 31, date_trunc('month', now() at time zone 'UTC')::date)`,
        [j.id],
      );
      await expect(mark(j.id, 31, 1, false)).rejects.toMatchObject({ code: '23514' });
      expect((await readJob(t.pool, j.id))!.blocked).toBeNull();
      const kept = await t.pool.query(`select cap_credits::int as cap, remaining_credits::int as left from job_budget_refusals where job_id = $1`, [j.id]);
      expect(kept.rows).toEqual([{ cap: 30, left: 30 }]);
      await expect(t.pool.query(`update job_budget_refusals set requested_credits = 1 where job_id = $1`, [j.id])).rejects.toMatchObject({ code: '42501' });
      await expect(t.pool.query(`delete from job_budget_refusals where job_id = $1`, [j.id])).rejects.toMatchObject({ code: '42501' });
    });

    it('the shortfall is never more than what was asked for, and a stage holding a reservation is not waiting', async () => {
      const { j } = await atTimeline(30);
      await expect(mark(j.id, 31, 32)).rejects.toMatchObject({ code: '23514' });
      // Claim the timeline (it reserves), then let the claim go: the stage now holds a reservation.
      const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(10), onlyJobId: j.id }, config);
      expect(c).toMatchObject({ stage: 'timeline' });
      await failAttempt(t.pool, { jobId: j.id, fence: c!.fence, token: c!.token, stage: 'timeline', error: 'x', now: clock.now() }, config);
      await expect(mark(j.id, 1000, 1)).rejects.toMatchObject({ code: '23514' });
    });

    it('while marked, only the shortfall, cap and period may change; the credits asked for and the time stay', async () => {
      const { j } = await atTimeline(30);
      await mark(j.id, 40, 10);
      await expect(t.pool.query(`update jobs set blocked_requested_credits = 1 where id = $1`, [j.id])).rejects.toMatchObject({ code: '23514' });
      await expect(t.pool.query(`update jobs set blocked_shortfall_credits = 41 where id = $1`, [j.id])).rejects.toMatchObject({ code: '23514' });
      await t.pool.query(`update jobs set blocked_shortfall_credits = 5, blocked_cap_credits = 35 where id = $1`, [j.id]);
      // A real mark at a charged stage can be discarded (the defined move).
      await discard(j.id);
      expect(await stateOf(j.id)).toEqual({ state: 'done', stage: null });
    });

    it('a claim refused for budget still marks the job through lib/jobs', async () => {
      const { j } = await atTimeline(30);
      expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: j.id }, config)).toBeNull();
      expect((await readJob(t.pool, j.id))!.blocked).toMatchObject({ shortfallCredits: 10 });
    });
  });

  // Phase-3 Verifier's recorded risk (REQ-TECH-48): a job could be put to running by hand with no attempt.
  it('the database refuses a job in running with no open attempt for its claim, checked when the transaction commits', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const q = await newJob(t.pool, C.channelIds[0], clock);
    const hand = `update jobs set state = 'running', fence = 1, lease_holder = 'lease-1', lease_expires_at = now() + interval '1 minute' where id = $1`;
    await expect(t.pool.query(hand, [q.id])).rejects.toMatchObject({ code: '23514' });
    expect(await stateOf(q.id)).toEqual({ state: 'queued', stage: 'screen' });
    // With the attempt recorded in the same transaction (as a claim does), it commits.
    const c = await t.connect();
    try {
      await c.query('begin');
      await c.query(hand, [q.id]);
      await c.query(`insert into job_stages (job_id, stage, first_claimed_at) values ($1, 'screen', now())`, [q.id]);
      await c.query(`insert into job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, 'screen', 1, 1, 'w', now())`, [q.id]);
      await c.query('commit');
      expect(await stateOf(q.id)).toEqual({ state: 'running', stage: 'screen' });
      // Ending the attempt while the job stays running is refused too.
      await expect(c.query(`update job_attempts set outcome = 'failed', ended_at = now() where job_id = $1`, [q.id])).rejects.toMatchObject({ code: '23514' });
    } finally {
      await c.end();
    }
  });

  // The phase-3 Verifier's recorded risk (REQ-TECH-25): a spend written for a failed job after it ended.
  it('a spend written for a failed job after it ended, by direct ledger calls, is offset by the next sweep', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const j = await newJob(t.pool, C.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: `w${i}`, clock, config, onlyJobId: j.id, behaviour: () => ({ do: 'fail' }) });
    expect((await readJob(t.pool, j.id))!.state).toBe('failed');
    await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: 90_000, jobId: j.id, stage: 'late-stage' });
    await settle(t.pool, { operationKey: stageOperationKey(j.id, 'late-stage'), actualCostMicros: 90_000 });
    const sum = async () => (await t.pool.query(`select coalesce(sum(credits), 0)::int as s from ledger_entries where job_id = $1`, [j.id])).rows[0].s;
    expect(await sum()).toBe(9);
    const s = await sweepStaleJobs(t.pool, {}, ledgerTestConfig());
    expect(s.errors).toEqual([]);
    expect(await sum()).toBe(0);
    const alerts = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'ended_job_held_budget'`, [j.id]);
    expect(alerts.rows[0].n).toBe(1);
    // A second sweep finds nothing more.
    await sweepStaleJobs(t.pool, {}, ledgerTestConfig());
    expect((await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'ended_job_held_budget'`, [j.id])).rows[0].n).toBe(1);
  });
});
