// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): what the database itself
// refuses (REQ-TECH-45: "any other change is refused by the code and by the database"), and
// row-level security for a creator's session and for service_role.
//
// Some tests here pass (coverage for mutations the builder's tests did not catch); the ones named
// FAULT fail now.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, type LedgerTestDb, type CreatorFixture } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, runToEnd, flatWorstCase } from './helpers/jobs-db';
import { claimNextStage, readJob } from '../lib/jobs';

let t: LedgerTestDb;
let A: CreatorFixture;
let B: CreatorFixture;
const clock = new FakeClock();
const config = jobsTestConfig({ maxConcurrentJobs: 100 });

beforeAll(async () => {
  t = await createLedgerTestDb('jvdb');
  A = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000 });
  B = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000 });
});
afterAll(async () => t?.drop());

const finish = () => ({ do: 'finish' as const });

/** Runs sql as a role inside a rolled-back transaction on a fresh connection. */
async function as<T>(role: 'authenticated' | 'service_role', userId: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = await t.connect();
  try {
    await c.query('begin');
    if (userId) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await c.query(`set local role ${role}`);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => {});
    await c.end();
  }
}

describe('jobs verify: moves the database refuses', () => {
  it('coverage: an ended job cannot have any column changed (not only its state)', async () => {
    const done = await newJob(t.pool, A.channelIds[0], clock);
    await runToEnd(t.pool, done.id, clock, config);
    const failed = await newJob(t.pool, A.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: failed.id, behaviour: () => ({ do: 'fail' }) });
    expect((await readJob(t.pool, failed.id))!.state).toBe('failed');
    for (const [sql, id] of [
      [`update jobs set discarded_at = now() where id = $1`, done.id],
      [`update jobs set approved_timeline_ref = null, end_reason = null where id = $1`, done.id],
      [`update jobs set end_reason = 'something else' where id = $1`, failed.id],
      [`update jobs set fence = fence + 1 where id = $1`, failed.id],
    ] as const) {
      await expect(t.pool.query(sql, [id]), sql).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('coverage: a live job\'s stage cannot move backward', async () => {
    const j = await newJob(t.pool, A.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: finish });
    expect((await readJob(t.pool, j.id))!.stage).toBe('voice');
    await expect(t.pool.query(`update jobs set stage = 'timeline' where id = $1`, [j.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('coverage: a queued manual job cannot be put straight into waiting_approval', async () => {
    const m = await newJob(t.pool, A.channelIds[0], clock, { flow: 'manual' });
    await expect(t.pool.query(`update jobs set state = 'waiting_approval', stage = 'approval' where id = $1`, [m.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('FAULT (low): the database lets a manual job skip the approval wait (timeline -> scene_code) with no approved timeline', async () => {
    const m = await newJob(t.pool, A.channelIds[0], clock, { flow: 'manual' });
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: m.id, behaviour: finish }); // screen
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: m.id }, config);
    expect(c).toMatchObject({ stage: 'timeline' });
    // A server-side bug writing the row directly: running at timeline -> queued at scene_code.
    const r = await t.pool
      .query(`update jobs set state = 'queued', stage = 'scene_code', lease_holder = null, lease_expires_at = null where id = $1`, [m.id])
      .then(() => 'accepted', (e) => e.code);
    expect(r, 'REQ-TECH-45/50: the move after a manual timeline is only to waiting_approval').toBe('23514');
  });

  it('FAULT (low): the database lets a job jump stages or end done from its first stage, with no saved results', async () => {
    const j = await newJob(t.pool, A.channelIds[0], clock);
    const jump = await t.pool.query(`update jobs set stage = 'render' where id = $1`, [j.id]).then(() => 'accepted', (e) => e.code);
    const j2 = await newJob(t.pool, A.channelIds[0], clock);
    await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: j2.id }, config);
    const done = await t.pool
      .query(`update jobs set state = 'done', stage = null, lease_holder = null, lease_expires_at = null where id = $1`, [j2.id])
      .then(() => 'accepted', (e) => e.code);
    expect({ jump, done }, 'the defined moves: a stage moves to the next one when it is finished; done only after check').toEqual({ jump: '23514', done: '23514' });
  });
});

describe('jobs verify: row-level security', () => {
  let jobA: string;
  let jobB: string;
  beforeAll(async () => {
    jobA = (await newJob(t.pool, A.channelIds[0], clock)).id;
    await workerStep(t.pool, { workerId: 'worker-host-7', clock, config, onlyJobId: jobA, behaviour: () => ({ do: 'fail' }) });
    await workerStep(t.pool, { workerId: 'worker-host-7', clock, config, onlyJobId: jobA, behaviour: finish });
    jobB = (await newJob(t.pool, B.channelIds[0], clock)).id;
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: jobB, behaviour: finish });
  });

  it('a creator cannot read another creator\'s jobs or stage records, by id or by listing', async () => {
    const seen = await as('authenticated', A.userId, async (c) => ({
      byId: (await c.query(`select id from jobs where id = $1`, [jobB])).rows,
      all: (await c.query(`select creator_id from jobs`)).rows,
      stages: (await c.query(`select job_id from job_stages where job_id = $1`, [jobB])).rows,
      allStages: (await c.query(`select distinct job_id from job_stages`)).rows,
    }));
    expect(seen.byId).toEqual([]);
    expect(seen.all.every((r) => r.creator_id === A.creatorId)).toBe(true);
    expect(seen.stages).toEqual([]);
    expect(seen.allStages.map((r) => r.job_id)).not.toContain(jobB);
  });

  it('a creator cannot write any jobs table, or read attempts', async () => {
    for (const stmt of [
      [`update jobs set end_reason = 'x' where id = $1`, [jobA]],
      [`delete from jobs where id = $1`, [jobA]],
      [`insert into jobs (creator_id, channel_id, project_id, kind, flow) values ($1, $2, gen_random_uuid(), 'first', 'manual')`, [A.creatorId, A.channelIds[0]]],
      [`insert into job_stages (job_id, stage, first_claimed_at) values ($1, 'voice', now())`, [jobA]],
      [`update job_stages set result_ref = 'x' where job_id = $1`, [jobA]],
      [`delete from job_stages where job_id = $1`, [jobA]],
      [`select * from job_attempts where job_id = $1`, [jobA]],
      [`insert into job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, 'screen', 3, 50, 'x', now())`, [jobA]],
      [`truncate jobs cascade`, []],
    ] as const) {
      await expect(as('authenticated', A.userId, (c) => c.query(stmt[0], [...stmt[1]] as unknown[])), stmt[0]).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('service_role: a finished stage row cannot be changed or deleted, nor its attempt rewritten', async () => {
    for (const sql of [
      `update job_stages set result_ref = 'other' where job_id = $1 and stage = 'screen'`,
      `update job_stages set finished_attempt = 1 where job_id = $1 and stage = 'screen'`,
      `update job_attempts set outcome = 'finished' where job_id = $1 and outcome = 'failed'`,
    ]) {
      await expect(as('service_role', null, (c) => c.query(sql, [jobA])), sql).rejects.toMatchObject({ code: '23514' });
    }
    for (const sql of [`delete from job_stages where job_id = $1`, `delete from job_attempts where job_id = $1`, `delete from jobs where id = $1`]) {
      await expect(as('service_role', null, (c) => c.query(sql, [jobA])), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('FAULT (low): service_role can insert an already-finished result for a stage the job has not reached', async () => {
    const r = await as('service_role', null, (c) =>
      c.query(`insert into job_stages (job_id, stage, first_claimed_at, result_ref, finished_attempt, finished_at, actual_cost_micros)
               values ($1, 'render', now(), 'forged', 1, now(), 0)`, [jobA]).then(() => 'accepted', (e) => e.code),
    );
    expect(r, 'a stage is finished only by finishStage, under a claim').not.toBe('accepted');
  });

  it('FAULT (low): the failure reason a creator reads carries the worker\'s raw internal error text', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const j = await newJob(t.pool, C.channelIds[0], clock);
    const secret = 'ENOENT /srv/worker-host-7/jobs/tmp/scene.js at Object.<anonymous> (internal)';
    for (let i = 0; i < 3; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'worker-host-7', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: j.id }, config);
      const { failAttempt } = await import('../lib/jobs');
      await failAttempt(t.pool, { jobId: j.id, fence: c!.fence, stage: c!.stage, error: secret, now: clock.now() }, config);
    }
    const seen = await as('authenticated', C.userId, async (c) => (await c.query(`select end_reason, lease_holder from jobs where id = $1`, [j.id])).rows[0]);
    // job_attempts is kept internal because it holds "worker names, raw error text" (the migration's
    // own words), yet the same raw text is copied into end_reason, which the creator reads.
    expect(seen.end_reason, 'creator-facing failure text').not.toContain(secret);
  });
});
