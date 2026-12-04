// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): REQ-TECH-55, a job waiting
// for budget, across cap raises and lowerings, a month turn, budget freed by another job, a discard and
// concurrent claims; the window after a wake; starvation; and one bad job in the claim queue.
//
// Tests named FAULT fail now; the others pass and stay as coverage.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, allAtOnce, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, jobRecordedCredits, openReservedCredits, usd } from './helpers/jobs-db';
import { claimNextStage, readJob, discardWaitingJob, wakeWaitingJobs, expireLeases, finishStage, reportRefusal } from '../lib/jobs';
import { setCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v2waiting', { poolSize: 40 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 1, budgetRecheckSeconds: 300 });
const ledger = ledgerTestConfig();
const nextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 1));

/** A job with screen and timeline finished (timeline charged 6), at scene_code, on an autopilot cap. */
async function waitingJob(clock: FakeClock, cap: number, C?: Awaited<ReturnType<typeof makeCreator>>) {
  C ??= await makeCreator(t.pool, { autopilotCap: cap, activePlan: true });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  for (let i = 0; i < 2; i++) {
    await workerStep(t.pool, { workerId: 'ok', clock, config, onlyJobId: job.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
  }
  expect(await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(40), onlyJobId: job.id }, config)).toBeNull();
  expect((await readJob(t.pool, job.id))!.blocked).not.toBeNull();
  return { job, C };
}

const claimFor = (clock: FakeClock, onlyJobId?: string, credits = 40, cfg = config) =>
  claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(credits), onlyJobId }, cfg);

describe('verify2: waiting for budget across cap changes and a month turn', () => {
  it('a raise that is still not enough wakes it, and the next claim puts it back to waiting with the new shortfall and no attempt', async () => {
    const clock = new FakeClock();
    const { job, C } = await waitingJob(clock, 40); // shortfall 6
    expect((await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 43 }, ledger)).ok).toBe(true);
    expect(await claimFor(clock, job.id)).toBeNull();
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', attemptsAtStage: 0, blocked: { shortfallCredits: 3 } });
    expect(await openReservedCredits(t.pool, job.id)).toBe(0);
  });

  it('lowering the cap while it waits does not wake it, end it or refund it', async () => {
    const clock = new FakeClock();
    const { job, C } = await waitingJob(clock, 40);
    expect((await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 10 }, ledger)).ok).toBe(true);
    expect(await wakeWaitingJobs(t.pool, { now: clock.now() })).not.toContain(job.id);
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', blocked: { shortfallCredits: 6 } });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(6);
  });

  it('a month turn wakes it even with the cap lowered meanwhile; a cap now too small for even the new month makes it wait again, in the new month', async () => {
    const clock = new FakeClock();
    const { job, C } = await waitingJob(clock, 40);
    await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 30 }, ledger);
    const turned = new FakeClock(nextMonth(clock.now()));
    expect((await expireLeases(t.pool, { now: turned.now() }, config)).woken).toContain(job.id);
    expect(await claimFor(turned, job.id)).toBeNull(); // 30 < 40 even in an empty month
    const j = (await readJob(t.pool, job.id))!;
    expect(j).toMatchObject({ state: 'queued', attemptsAtStage: 0, blocked: { shortfallCredits: 10 } });
    const p = await t.pool.query(`select blocked_period::text as p from jobs where id = $1`, [job.id]);
    expect(p.rows[0].p).toBe(nextMonth(clock.now()).toISOString().slice(0, 8) + '01');
  });

  it('eight workers claiming at once after a raise that fits exactly one waiting job: exactly one is claimed, the other waits again, no attempt counted for it, no cap exceeded', async () => {
    const clock = new FakeClock();
    const wide = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5, budgetRecheckSeconds: 300 });
    const D = await makeCreator(t.pool, { autopilotCap: 40, activePlan: true });
    const j1 = await waitingJob(clock, 0, D); // D: 40 - 6 = 34, short 6
    clock.advance(1);
    const j2 = (await newJob(t.pool, D.channelIds[0], clock));
    for (let i = 0; i < 2; i++) await workerStep(t.pool, { workerId: 'ok', clock, config: wide, onlyJobId: j2.id, worstCaseCredits: 20, behaviour: () => ({ do: 'finish', costCredits: 6 }) });
    expect(await claimFor(clock, j2.id, 40, wide)).toBeNull(); // 40 - 12 = 28 left, both wait
    // Raise to 70: 70 - 12 = 58 left, which fits exactly one worst case of 40.
    expect((await setCap(t.pool, { channelId: D.channelIds[0], kind: 'autopilot', credits: 70 }, ledger)).ok).toBe(true);
    const claims = await allAtOnce(8, async (i, ready) => {
      const c = await t.connect();
      try {
        await ready;
        return await claimNextStage(c, { workerId: `w${i}`, now: clock.now(), worstCaseMicros: flatWorstCase(40) }, wide);
      } finally {
        await c.end();
      }
    });
    const mine = claims.filter((c) => c && (c.jobId === j1.job.id || c.jobId === j2.id));
    expect(mine.length).toBe(1);
    const waitingOne = mine[0]!.jobId === j1.job.id ? j2.id : j1.job.id;
    expect(await readJob(t.pool, waitingOne)).toMatchObject({ state: 'queued', attemptsAtStage: 0, blocked: { shortfallCredits: 22 } });
    expect(await openReservedCredits(t.pool, waitingOne)).toBe(0);
    const over = await t.pool.query(`select count(*)::int as n from cap_periods p join budget_caps c on c.id = p.cap_id where p.spent_credits + p.reserved_credits > c.cap_credits`);
    expect(over.rows[0].n).toBe(0);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('a discard racing claims after a raise: either the discard wins (done, nothing refunded, nothing reserved) or a claim does (running on budget held); never both, never stuck', async () => {
    for (let round = 0; round < 10; round++) {
      const clock = new FakeClock();
      const { job, C } = await waitingJob(clock, 40);
      // The raise makes it fit; the creator discards at the same moment as workers claim.
      await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 200 }, ledger);
      const [d, c1, c2] = await Promise.all([
        discardWaitingJob(t.pool, { jobId: job.id, creatorId: C.creatorId }),
        claimFor(clock, job.id),
        claimFor(clock, job.id),
      ]);
      const j = (await readJob(t.pool, job.id))!;
      const claimed = [c1, c2].filter(Boolean).length;
      if (j.state === 'done') {
        expect({ claimed, open: await openReservedCredits(t.pool, job.id), recorded: await jobRecordedCredits(t.pool, job.id) }, `round ${round}`).toEqual({ claimed: 0, open: 0, recorded: 6 });
      } else {
        // The wake (inside the claim) ran first, so the discard found no wait and the claim ran.
        expect({ d, state: j.state, claimed, open: await openReservedCredits(t.pool, job.id) }, `round ${round}`).toEqual({ d: { ok: false, reason: 'not_waiting_for_budget' }, state: 'running', claimed: 1, open: 40 });
      }
    }
  });

  it('it is never woken into running without budget held, and holds no slot: a creator at the limit with a waiting job still runs its next job', async () => {
    const clock = new FakeClock();
    const { job, C } = await waitingJob(clock, 40);
    for (let i = 0; i < 10; i++) {
      clock.advance(301);
      await wakeWaitingJobs(t.pool, { now: clock.now() });
      await claimFor(clock, job.id);
    }
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'queued', attemptsAtStage: 0 });
    const attempts = await t.pool.query(`select count(*)::int as n from job_attempts where job_id = $1 and stage = 'scene_code'`, [job.id]);
    expect(attempts.rows[0].n).toBe(0);
    const other = await newJob(t.pool, C.channelIds[0], clock);
    expect((await claimFor(clock, other.id))?.jobId).toBe(other.id);
  });
});

describe('verify2: the window after a wake', () => {
  it('FAULT (low): woken by a raise that is still not enough while the creator\'s slots are full, the job shows no shortfall and cannot be ended until a slot frees (REQ-TECH-55: "shows the creator the shortfall", "the creator can end it")', async () => {
    const clock = new FakeClock();
    const { job, C } = await waitingJob(clock, 40);
    // Another job of the creator holds the only slot (limit 1), for as long as it renders.
    const busy = await newJob(t.pool, C.channelIds[0], clock);
    const held = await claimFor(clock, busy.id);
    expect(held).toMatchObject({ stage: 'screen' });
    await setCap(t.pool, { channelId: C.channelIds[0], kind: 'autopilot', credits: 41 }, ledger); // still 5 short
    for (let i = 0; i < 5; i++) {
      clock.advance(20);
      await claimFor(clock); // workers keep claiming; the woken job is never a candidate (its creator is at the limit)
    }
    const j = (await readJob(t.pool, job.id))!;
    const d = await discardWaitingJob(t.pool, { jobId: job.id, creatorId: C.creatorId });
    console.log('[jobs-verify2] after a wake, slots full:', JSON.stringify({ blocked: j.blocked, discard: d }));
    expect({ shortfallShown: j.blocked !== null, canEnd: d.ok }).toEqual({ shortfallShown: true, canEnd: true });
  });
});

describe('verify2: starvation and one bad job in the queue', () => {
  // Each test here claims with no job named, so it gets a database of its own.
  let own: LedgerTestDb;
  beforeEach(async () => (own = await createLedgerTestDb('v2queue')));
  afterEach(async () => own?.drop());
  const claimOwn = (clock: FakeClock, onlyJobId?: string, credits = 40, cfg = config) =>
    claimNextStage(own.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(credits), onlyJobId }, cfg);
  it('120 older waiting jobs due for their re-check delay a claimable job by at most two claims (the candidate list is 100 long)', async () => {
    const clock = new FakeClock();
    const wide = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 1, budgetRecheckSeconds: 300 });
    // 120 creators, each with one job waiting at scene_code on a cap of 10 (worst case 40).
    for (let i = 0; i < 120; i++) {
      const C = await makeCreator(own.pool, { autopilotCap: 10 });
      const j = await newJob(own.pool, C.channelIds[0], clock);
      await workerStep(own.pool, { workerId: 'ok', clock, config: wide, onlyJobId: j.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    }
    await claimOwn(clock, undefined, 40, wide); // marks up to 100 of them waiting
    for (let k = 0; k < 3; k++) await claimOwn(clock, undefined, 40, wide);
    clock.advance(301);
    const fresh = await newJob(own.pool, (await makeCreator(own.pool, { autopilotCap: 1000 })).channelIds[0], clock);
    let claimsNeeded = 0;
    for (; claimsNeeded < 5; claimsNeeded++) {
      const c = await claimOwn(clock, undefined, 40, wide);
      if (c?.jobId === fresh.id) break;
      if (c) await finishStage(own.pool, { jobId: c.jobId, fence: c.fence, stage: c.stage, resultRef: 'x', cost: { provider: 'f', unit: 'u', unitsUsed: 1, costMicros: usd(1) }, now: clock.now() });
    }
    console.log('[jobs-verify2] claims before the fresh job was reached:', claimsNeeded);
    expect(claimsNeeded).toBeLessThanOrEqual(2);
  });

  it('FAULT (medium): one job whose worst case cannot be computed (the hook throws, or gives 0) stops every claim, for every creator, for as long as it is queued', async () => {
    const clock = new FakeClock();
    const wide = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5 });
    const A = await makeCreator(own.pool, { autopilotCap: 1000 });
    const bad = await newJob(own.pool, A.channelIds[0], clock);
    await workerStep(own.pool, { workerId: 'ok', clock, config: wide, onlyJobId: bad.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    clock.advance(1);
    const B = await makeCreator(own.pool, { autopilotCap: 1000 });
    const good = await newJob(own.pool, B.channelIds[0], clock);
    // The worst case of a stage is computed from the job (for example, TTS from the script's length).
    // For this one job it cannot be: the hook throws. Every other job's is fine.
    const worst = (j: { id: string }) => {
      if (j.id === bad.id) throw new Error('no script to price');
      return usd(40);
    };
    const outcomes: string[] = [];
    for (let k = 0; k < 3; k++) {
      outcomes.push(await claimNextStage(own.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: worst }, wide)
        .then((c) => (c ? `claimed ${c.jobId === good.id ? 'good' : c.jobId === bad.id ? 'bad' : 'other'}` : 'none'), (e: Error) => `threw: ${e.message}`));
    }
    // The same with a worst case of 0 credits, which the ledger refuses.
    const zero = await claimNextStage(own.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: (j) => (j.id === bad.id ? 0 : usd(40)) }, wide)
      .then((c) => (c ? `claimed ${c.jobId === good.id ? 'good' : c.jobId === bad.id ? 'bad' : 'other'}` : 'none'), (e: Error) => `threw: ${e.message}`);
    console.log('[jobs-verify2] one bad job in the queue:', JSON.stringify({ outcomes, zero }));
    expect(outcomes, 'another creator\'s job must still be claimed').toContain('claimed good');
  });
});
