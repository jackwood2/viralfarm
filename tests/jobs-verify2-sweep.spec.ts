// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): the jobs layer's backstop
// (sweepStaleJobs, REQ-TECH-26) after the fix, raced with claims, finishes, discards and lease expiry,
// many at once; and late-cost logging (REQ-TECH-47 as amended, REQ-TECH-24).
//
// Tests named FAULT fail now; the others pass and stay as coverage.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, usd, jobRecordedCredits } from './helpers/jobs-db';
import {
  claimNextStage, finishStage, failAttempt, reportRefusal, readJob, sweepStaleJobs, expireLeases, discardTimeline, renewLease, type Claim,
} from '../lib/jobs';
import { checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v2jsweep', { poolSize: 40 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const ledger = ledgerTestConfig({ reservationMaxAgeSeconds: 600 });
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(credits) });

async function claimedAt(stage: 'timeline' | 'voice', clock: FakeClock, flow: 'manual' | 'autopilot' = 'autopilot') {
  const C = await makeCreator(t.pool, { autopilotCap: 100_000, manualCap: 100_000 });
  const job = await newJob(t.pool, C.channelIds[0], clock, { flow });
  for (let i = 0; i < 6; i++) {
    const j = (await readJob(t.pool, job.id))!;
    if (j.stage === stage) break;
    if (j.state === 'waiting_approval') {
      const { approveTimeline } = await import('../lib/jobs');
      await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'a', creatorId: C.creatorId });
      continue;
    }
    await workerStep(t.pool, { workerId: 'pre', clock, config, onlyJobId: job.id, worstCaseCredits: 30, behaviour: () => ({ do: 'finish', costCredits: 10 }) });
  }
  const claim = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage });
  return { claim: claim!, C };
}

describe('verify2: the jobs backstop', () => {
  it('FAULT (low): a job that ended without its reservations being released is never released by the backstop (REQ-TECH-26: "No reservation stays open forever")', async () => {
    // Any path that ends a job outside lib/jobs leaves this: a hook that committed early
    // (ledger-verify2-sweep), a direct UPDATE by server code, a restore. The jobs hook declines an
    // ended job, and the ledger then does nothing with its open reservation, on every run.
    const clock = new FakeClock();
    const { claim } = await claimedAt('timeline', clock);
    await t.pool.query(
      `update jobs set state = 'failed', end_code = 'stuck', end_reason = 'This video was stuck and has been stopped. Nothing from it is charged to your budget.',
              lease_holder = null, lease_expires_at = null where id = $1`,
      [claim.jobId],
    );
    const reasons: string[] = [];
    for (let k = 1; k <= 3; k++) {
      const s = await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + k * 86_400_000) }, ledger);
      reasons.push(s.skippedJobs.filter((x) => x.jobId === claim.jobId).map((x) => x.reason).join());
    }
    const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [claim.jobId]);
    console.log('[jobs-verify2] ended job with an open reservation:', JSON.stringify({ reasons, open: open.rows[0].n }));
    expect(open.rows[0].n, 'still open after three daily sweeps').toBe(0);
  });

  it('many sweeps at once, racing finishes, failures, expiries, claims and discards (8 seeds): every job ends consistently; no done job loses spend; no job failed twice', async () => {
    for (let seed = 1; seed <= 8; seed++) {
      const rnd = seeded(seed);
      const clock = new FakeClock();
      const items: { claim: Claim; C: { creatorId: string }; flow: 'manual' | 'autopilot' }[] = [];
      for (let i = 0; i < 6; i++) {
        const flow = rnd() < 0.5 ? 'manual' : 'autopilot';
        const r = await claimedAt(rnd() < 0.5 ? 'timeline' : 'voice', clock, flow);
        items.push({ ...r, flow });
      }
      const sweepAt = new Date(clock.now().getTime() + 3600_000);
      const ops: Promise<unknown>[] = [];
      for (let k = 0; k < 4; k++) ops.push(sweepStaleJobs(t.pool, { now: sweepAt }, ledger));
      for (const it of items) {
        const base = { jobId: it.claim.jobId, fence: it.claim.fence, stage: it.claim.stage, now: clock.now() };
        const r = rnd();
        if (r < 0.4) ops.push(finishStage(t.pool, { ...base, resultRef: 'x', cost: cost(7) }));
        else if (r < 0.55) ops.push(failAttempt(t.pool, { ...base, error: 'e', cost: cost(1) }, config));
        else if (r < 0.65) ops.push(reportRefusal(t.pool, { ...base, reason: 'no' }));
        else if (r < 0.8) ops.push(renewLease(t.pool, { jobId: base.jobId, fence: base.fence, now: clock.now() }, config));
        else ops.push(expireLeases(t.pool, { now: new Date(clock.now().getTime() + 120_000) }, config));
        if (it.flow === 'manual' && rnd() < 0.5) ops.push(discardTimeline(t.pool, { jobId: base.jobId, creatorId: it.C.creatorId }));
        if (rnd() < 0.3) ops.push(claimNextStage(t.pool, { workerId: 'x', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: base.jobId }, config));
      }
      const results = await Promise.allSettled(ops);
      const errors = results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason));
      expect(errors, `seed ${seed}`).toEqual([]);
      const sweeps = results.slice(0, 4).map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof sweepStaleJobs>>>).value);
      const failedBy = new Map<string, number>();
      for (const s of sweeps) {
        expect(s.errors, `seed ${seed}`).toEqual([]);
        for (const id of s.failedJobs) failedBy.set(id, (failedBy.get(id) ?? 0) + 1);
      }
      for (const [id, n] of failedBy) expect(n, `seed ${seed}: job ${id} failed by ${n} sweeps`).toBe(1);
      for (const it of items) {
        const j = (await readJob(t.pool, it.claim.jobId))!;
        const recorded = await jobRecordedCredits(t.pool, j.id);
        const rel = await t.pool.query(`select count(*)::int as n from ledger_entries where job_id = $1 and kind = 'release'`, [j.id]);
        const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [j.id]);
        const ctx = `seed ${seed} job ${j.id} ${j.state} ${j.stage}`;
        if (j.state === 'failed' || j.state === 'refused') expect({ recorded, open: open.rows[0].n }, ctx).toEqual({ recorded: 0, open: 0 });
        if (j.state === 'done' || j.state === 'queued' || j.state === 'waiting_approval') expect(rel.rows[0].n, ctx).toBe(0);
        if (j.state === 'done') expect(open.rows[0].n, ctx).toBe(0);
        if (failedBy.has(j.id)) expect({ state: j.state, endCode: j.endCode }, ctx).toEqual({ state: 'failed', endCode: 'stuck' });
      }
      expect(await checkStoredTotals(t.pool), `seed ${seed}`).toEqual([]);
    }
  });
});

describe('verify2: late-cost logging', () => {
  it('a late worker\'s cost is logged once, as ViralFarm\'s, against its own attempt, however many late writes it sends, concurrently or not', async () => {
    const clock = new FakeClock();
    const { claim: a } = await claimedAt('timeline', clock);
    clock.advance(61);
    const b = await claimNextStage(t.pool, { workerId: 'B', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: a.jobId }, config);
    expect(b).toMatchObject({ attempt: 2 });
    const base = { jobId: a.jobId, fence: a.fence, stage: a.stage, now: clock.now() };
    const outs = await Promise.all([
      ...Array.from({ length: 6 }, () => finishStage(t.pool, { ...base, resultRef: 'late', cost: cost(9) })),
      ...Array.from({ length: 3 }, () => failAttempt(t.pool, { ...base, error: 'e', cost: cost(9) }, config)),
      ...Array.from({ length: 3 }, () => reportRefusal(t.pool, { ...base, reason: 'r', cost: cost(9) })),
    ]);
    for (const o of outs) expect(o).toMatchObject({ ok: false, reason: 'not_current' });
    const rows = await t.pool.query(`select attempt, borne_by, cost_micros::int as c from cost_log where job_id = $1 and stage = 'timeline' and attempt = 1`, [a.jobId]);
    expect(rows.rows).toEqual([{ attempt: 1, borne_by: 'viralfarm', c: usd(9) }]);
    expect((await readJob(t.pool, a.jobId))!).toMatchObject({ state: 'running', fence: b!.fence });
  });

  it('nothing is logged for a fence that names no attempt of that job, an attempt at another stage, or an attempt that ended by its own report', async () => {
    const clock = new FakeClock();
    const { claim } = await claimedAt('voice', clock); // earlier attempts: screen, timeline, scene_code finished
    const before = await t.pool.query(`select count(*)::int as n from cost_log where job_id = $1`, [claim.jobId]);
    // A fence this job never had; a finished attempt's fence; the live attempt's fence with the wrong stage.
    await finishStage(t.pool, { jobId: claim.jobId, fence: 999, stage: 'voice', resultRef: 'x', cost: cost(50), now: clock.now() });
    await finishStage(t.pool, { jobId: claim.jobId, fence: claim.fence - 1, stage: 'scene_code', resultRef: 'x', cost: cost(50), now: clock.now() });
    await finishStage(t.pool, { jobId: claim.jobId, fence: claim.fence, stage: 'render', resultRef: 'x', cost: cost(50), now: clock.now() });
    // A failure reported, then reported again late: logged once, by the first report.
    await failAttempt(t.pool, { jobId: claim.jobId, fence: claim.fence, stage: 'voice', error: 'e', cost: cost(2), now: clock.now() }, config);
    await failAttempt(t.pool, { jobId: claim.jobId, fence: claim.fence, stage: 'voice', error: 'e', cost: cost(2), now: clock.now() }, config);
    const after = await t.pool.query(`select count(*)::int as n from cost_log where job_id = $1`, [claim.jobId]);
    expect(after.rows[0].n - before.rows[0].n).toBe(1);
  });

  // Phase 3: this RISK test recorded the behaviour before commit d4fa331, which bounds a late cost at the
  // stage's reserved worst case and adds a claim token. It now records the new behaviour. The risk is
  // smaller, not gone: the token is optional (a write without one is still checked by fence alone), so a
  // caller naming another creator's job and its expired attempt's fence still logs a cost against it, up
  // to that stage's worst case. And the bound is not in REQ-TECH-47 / 24's words ("the provider cost it
  // reports is still written to the cost log"): above the bound the cost log holds the bound, and the
  // reported figure is only in the alert. Recorded in the phase-3 report as a row to settle, not a fault.
  it('RISK, recorded as it is (after d4fa331): without a token, a caller naming another creator\'s job and its expired attempt\'s fence still logs a cost against it, bounded by the stage\'s worst case, with an alert carrying the reported figure', async () => {
    const clock = new FakeClock();
    const { claim: victim } = await claimedAt('timeline', clock);
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const r = await finishStage(t.pool, { jobId: victim.jobId, fence: victim.fence, stage: 'timeline', resultRef: 'x', cost: cost(1_000_000), now: clock.now() });
    expect(r).toMatchObject({ ok: false, reason: 'not_current' });
    const rows = await t.pool.query(`select cost_micros::bigint::text as c from cost_log where job_id = $1 and operation_key like '%:late'`, [victim.jobId]);
    // claimedAt reserves 30 credits for the stage: the logged cost is bounded there.
    expect(rows.rows).toEqual([{ c: String(usd(30)) }]);
    const alert = await t.pool.query(`select detail from alerts where job_id = $1 and kind = 'late_cost_over_worst_case'`, [victim.jobId]);
    expect(alert.rows.map((a) => a.detail)).toEqual([{ reportedCostMicros: usd(1_000_000), loggedCostMicros: usd(30) }]);
    expect(await jobRecordedCredits(t.pool, victim.jobId)).toBe(0); // the creator's cap is untouched
    // With a wrong token the same late write logs nothing.
    const clock2 = new FakeClock();
    const { claim: v2 } = await claimedAt('timeline', clock2);
    clock2.advance(61);
    await expireLeases(t.pool, { now: clock2.now() }, config);
    await finishStage(t.pool, { jobId: v2.jobId, fence: v2.fence, token: '00000000-0000-4000-8000-000000000000', stage: 'timeline', resultRef: 'x', cost: cost(5), now: clock2.now() });
    const rows2 = await t.pool.query(`select count(*)::int as n from cost_log where job_id = $1 and operation_key like '%:late'`, [v2.jobId]);
    expect(rows2.rows[0].n).toBe(0);
  });

  it('OPEN QUESTION, recorded as it is: a worker that finished, lost the answer, ran the stage again and reports again with the same fence has the second run\'s cost logged nowhere', async () => {
    const clock = new FakeClock();
    const { claim } = await claimedAt('timeline', clock);
    expect(await finishStage(t.pool, { jobId: claim.jobId, fence: claim.fence, stage: 'timeline', resultRef: 'r1', cost: cost(7), now: clock.now() })).toMatchObject({ ok: true });
    expect(await finishStage(t.pool, { jobId: claim.jobId, fence: claim.fence, stage: 'timeline', resultRef: 'r2', cost: cost(8), now: clock.now() })).toMatchObject({ ok: false, reason: 'not_current' });
    const rows = await t.pool.query(`select cost_micros::int as c from cost_log where job_id = $1 and stage = 'timeline' order by id`, [claim.jobId]);
    expect(rows.rows).toEqual([{ c: usd(7) }]);
  });
});
