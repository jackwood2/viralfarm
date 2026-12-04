// Verifier, phase 3 (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md): the fixes of commit d4fa331
// (phase-2 faults N2 to N5) attacked past what the phase-2 tests and the Implementer's tests try, and two
// direct-SQL routes around REQ-TECH-45 / 48 recorded as they are.
//
// Tests named FAULT fail now; RISK tests pass and record behaviour the report discusses.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, runToEnd, usd, jobRecordedCredits } from './helpers/jobs-db';
import { createJob, readJob, claimNextStage, approveTimeline, sweepStaleJobs, expireLeases, finishStage, failAttempt, renewLease, type Job } from '../lib/jobs';
import { reserve, settle, stageOperationKey } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v3jobsfix', { poolSize: 10 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5 });

async function doneJob(flow: 'manual' | 'autopilot', C: Awaited<ReturnType<typeof makeCreator>>, prev?: Job): Promise<Job> {
  const clock = new FakeClock();
  const job = prev
    ? await createJob(t.pool, { kind: 'revision', revisionOf: prev.id, creatorId: C.creatorId, channelId: prev.channelId, projectId: prev.projectId, flow })
    : await newJob(t.pool, C.channelIds[0], clock, { flow });
  await runToEnd(t.pool, job.id, clock, config);
  if ((await readJob(t.pool, job.id))!.state === 'waiting_approval') {
    expect((await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: `approved/${job.id}.json`, creatorId: C.creatorId })).ok).toBe(true);
    await runToEnd(t.pool, job.id, clock, config);
  }
  const j = (await readJob(t.pool, job.id))!;
  expect(j.state).toBe('done');
  return j;
}

describe('verify3: revisions four deep (N3, N4)', () => {
  for (const flow of ['autopilot', 'manual'] as const) {
    it(`${flow}: every revision down a chain of four starts from the first generation's timeline`, async () => {
      const C = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000, activePlan: true });
      const first = await doneJob(flow, C);
      const want = flow === 'manual' ? `approved/${first.id}.json` : first.results.timeline!.resultRef;
      let prev = first;
      for (let depth = 1; depth <= 4; depth++) {
        const rev = await doneJob(flow, C, prev);
        expect(rev.revisionBase?.jobId).toBe(prev.id);
        expect(rev.revisionBase?.timelineRef, `depth ${depth}`).toBe(want);
        expect(rev.revisionBase?.results.timeline?.resultRef, `depth ${depth}`).toBe(first.results.timeline!.resultRef);
        expect(rev.revisionBase?.approvedTimelineRef ?? null).toBe(flow === 'manual' ? want : null);
        prev = rev;
      }
    });
  }

  it('the database refuses a revision whose flow differs from the job it revises, inserted directly, both ways', async () => {
    const C = await makeCreator(t.pool, { manualCap: 100_000, autopilotCap: 100_000, activePlan: true });
    for (const flow of ['autopilot', 'manual'] as const) {
      const done = await doneJob(flow, C);
      const other = flow === 'manual' ? 'autopilot' : 'manual';
      const code = await t.pool
        .query(
          `insert into jobs (creator_id, channel_id, project_id, kind, revision_of, flow, stage) values ($1, $2, $3, 'revision', $4, $5, 'screen')`,
          [C.creatorId, done.channelId, done.projectId, done.id, other],
        )
        .then(() => 'accepted', (e) => e.code);
      expect(code, `${flow} -> ${other}`).toBe('23514');
    }
  });
});

describe('verify3: a worst case that cannot be had fails that job alone (N2)', () => {
  const bads: [string, (j: Job) => number | Promise<number>][] = [
    ['NaN', () => NaN],
    ['negative', () => -5],
    ['a fraction', () => 1.5],
    ['Infinity', () => Infinity],
    ['a string', () => '50' as unknown as number],
    ['a rejected promise', () => Promise.reject(new Error('no price'))],
    ['above the safe range', () => 2 ** 60],
  ];
  for (const [what, worst] of bads) {
    it(`${what}: the bad job fails with the internal reason and an alert; another creator's job is claimed in the same call`, async () => {
      const clock = new FakeClock();
      const A = await makeCreator(t.pool, { autopilotCap: 1000 });
      const bad = await newJob(t.pool, A.channelIds[0], clock);
      await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: bad.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
      // The bad job is now queued at its first charged stage (timeline), screening done.
      clock.advance(1);
      const B = await makeCreator(t.pool, { autopilotCap: 1000 });
      const good = await newJob(t.pool, B.channelIds[0], clock);
      const claim = await claimNextStage(
        t.pool,
        { workerId: 'w2', now: clock.now(), worstCaseMicros: (j, s) => (j.id === bad.id ? worst(j) : usd(10 + (s === 'screen' ? 0 : 0))) },
        config,
      );
      expect(claim?.jobId).toBe(good.id);
      const b = (await readJob(t.pool, bad.id))!;
      expect({ state: b.state, endCode: b.endCode, attempts: b.attemptsAtStage }).toEqual({ state: 'failed', endCode: 'internal', attempts: 0 });
      const a = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'job_failed'`, [bad.id]);
      expect(a.rows[0].n).toBe(1);
      expect(await jobRecordedCredits(t.pool, bad.id)).toBe(0);
    });
  }
});

describe('verify3: an ended job holds nothing (N5)', () => {
  it('a reservation opened for a done job by a stray call is released by the next sweep, and nothing it charged before is refunded', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const job = await doneJob('autopilot', C);
    const before = await jobRecordedCredits(t.pool, job.id);
    const r = await reserve(t.pool, { channelId: job.channelId, capKind: 'autopilot', worstCaseCostMicros: usd(7), jobId: job.id, stage: 'render-again' });
    expect(r.granted && r.held).toBe(true);
    const s = await sweepStaleJobs(t.pool, {}, ledgerTestConfig());
    expect(s.errors).toEqual([]);
    const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [job.id]);
    expect(open.rows[0].n).toBe(0);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(before);
    const a = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'ended_job_held_budget'`, [job.id]);
    expect(a.rows[0].n).toBe(1);
  });

  // Rewritten in phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): this was a RISK test
  // recording that the spend stayed. Commit 9c60f81 makes releaseEndedJobsHolds offset a failed or refused
  // job's un-offset spend too, which is what REQ-TECH-25 says ("After it, the job contributes zero"). The old
  // assertion (9 credits stay) recorded behaviour the row never wanted, so it now asserts the row: zero after
  // the sweep, one alert, and a second sweep changes nothing.
  it('(was RISK, fixed in 9c60f81) a spend written for a failed job after it ended, by direct ledger calls, is offset by the next sweep: the job contributes zero again', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: `w${i}`, clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'fail' }) });
    expect((await readJob(t.pool, job.id))!.state).toBe('failed');
    const key = stageOperationKey(job.id, 'late-stage');
    await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(9), jobId: job.id, stage: 'late-stage' });
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(9) });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(9);
    const s = await sweepStaleJobs(t.pool, {}, ledgerTestConfig());
    expect(s.errors).toEqual([]);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    const alerts = async () => (await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'ended_job_held_budget'`, [job.id])).rows[0].n;
    expect(await alerts()).toBe(1);
    const again = await sweepStaleJobs(t.pool, {}, ledgerTestConfig());
    expect(again.errors).toEqual([]);
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    expect(await alerts()).toBe(1);
  });
});

describe('verify3: direct SQL around the move rules (REQ-TECH-45, 48), recorded as it is', () => {
  // REQ-TECH-45: "any other change is refused by the code and by the database, including a change made
  // directly in SQL that ... ends a job without its stages' results". The discard of a job waiting for
  // budget is a defined move, but the database takes "waiting for budget" from the blocked_* columns,
  // which any connection that may update jobs can set with no refusal behind them.
  it('FAULT (low): by direct SQL a queued job is marked "waiting for budget" (no refusal behind it) and then ended done by a discard, without its stages\' results', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const job = await newJob(t.pool, C.channelIds[0], new FakeClock());
    const r = await t.pool
      .query(
        `update jobs set blocked_at = now(), blocked_shortfall_credits = 1, blocked_cap_credits = 0, blocked_requested_credits = 1,
                blocked_period = date_trunc('month', now() at time zone 'UTC')::date where id = $1;`,
        [job.id],
      )
      .then(() => t.pool.query(
        `update jobs set state = 'done', stage = null, discarded_at = now(), blocked_at = null, blocked_shortfall_credits = null,
                blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null where id = $1`,
        [job.id],
      ))
      .then(() => 'accepted', (e) => e.code);
    console.log('[jobs-verify3] hand-made wait, then discard:', r, (await readJob(t.pool, job.id))!.state);
    expect(r, 'the database should refuse ending a never-run job done this way').not.toBe('accepted');
  });

  // Rewritten in phase 4: this RISK test recorded that the update was accepted. Commit 9c60f81 adds a deferred
  // constraint trigger (a running job must have an open attempt for its fence and stage at commit), so the
  // database now refuses it, which is what REQ-TECH-48 ("an attempt is counted when a stage is claimed") wants.
  it('(was RISK, fixed in 9c60f81) putting a job to running by hand with no attempt recorded is refused at commit', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const job = await newJob(t.pool, C.channelIds[0], new FakeClock());
    const r = await t.pool
      .query(`update jobs set state = 'running', fence = 1, lease_holder = 'lease-1', lease_expires_at = now() + interval '1 minute' where id = $1`, [job.id])
      .then(() => 'accepted', (e) => e.code);
    expect(r).toBe('23514');
    expect((await readJob(t.pool, job.id))!.state).toBe('queued');
    const n = await t.pool.query(`select count(*)::int as n from job_attempts where job_id = $1`, [job.id]);
    expect(n.rows[0].n).toBe(0);
    void randomUUID;
  });
});

describe('verify3: a late worker\'s cost above its stage\'s worst case (REQ-TECH-47, 24)', () => {
  // Rewritten in phase 4: this FAULT test asserted the old words of REQ-TECH-47 (the reported cost written as
  // reported). The row was amended (commit f446232, after this report's F4): the cost is written "at no more
  // than the stage's worst-case cost; a reported figure above that is written at the worst case and an alert
  // carries the figure reported". The test now asserts the amended row: logged at the worst case the stage's
  // first claim reserved (usd(30)), all ViralFarm's (nothing charged), one alert carrying the reported figure.
  it('(was FAULT F4, row amended) a late worker\'s reported cost above the worst case is logged at the worst case, with an alert carrying the reported figure', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    const claim = await claimNextStage(t.pool, { workerId: 'late', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(30) }, config);
    expect(claim?.stage).toBe('timeline');
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const reported = usd(45);
    const r = await finishStage(t.pool, {
      jobId: job.id, fence: claim!.fence, token: claim!.token, stage: 'timeline', resultRef: 'x', now: clock.now(),
      cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: reported },
    });
    expect(r).toMatchObject({ ok: false, reason: 'not_current' });
    const rows = await t.pool.query(
      `select cost_micros::bigint::int as c, borne_by, charged_micros::int as ch, viralfarm_micros::int as vf from cost_log where job_id = $1 and operation_key like '%:late'`,
      [job.id],
    );
    expect(rows.rows).toEqual([{ c: usd(30), borne_by: 'viralfarm', ch: 0, vf: usd(30) }]);
    const al = await t.pool.query(`select detail from alerts where job_id = $1 and kind = 'late_cost_over_worst_case'`, [job.id]);
    expect(al.rows).toHaveLength(1);
    expect(al.rows[0].detail).toMatchObject({ reportedCostMicros: reported, loggedCostMicros: usd(30) });
  });
});

describe('verify3: the claim token on a live lease (d4fa331; mutant J14 survived every other test)', () => {
  it('with the lease live and the fence right, a wrong token is refused for finish, fail and renew, and changes nothing', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(10) }, config);
    const wrong = '00000000-0000-4000-8000-000000000000';
    const base = { jobId: job.id, fence: c!.fence, token: wrong, stage: c!.stage, now: clock.now() };
    const cost = { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: 1 };
    expect(await finishStage(t.pool, { ...base, resultRef: 'x', cost })).toMatchObject({ ok: false, reason: 'not_current' });
    expect(await failAttempt(t.pool, { ...base, error: 'e', cost }, config)).toMatchObject({ ok: false, reason: 'not_current' });
    expect(await renewLease(t.pool, { jobId: job.id, fence: c!.fence, token: wrong, now: clock.now() }, config)).toMatchObject({ ok: false });
    const j = (await readJob(t.pool, job.id))!;
    expect({ state: j.state, stage: j.stage, attempts: j.attemptsAtStage }).toEqual({ state: 'running', stage: 'screen', attempts: 1 });
    // The right token still works.
    expect(await finishStage(t.pool, { ...base, token: c!.token, resultRef: 'x', cost })).toMatchObject({ ok: true });
  });
});
