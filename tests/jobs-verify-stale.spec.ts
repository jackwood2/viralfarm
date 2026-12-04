// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): writes from a worker that
// no longer holds the job, and the manual flow's wait for approval (REQ-PROD-19) tried with every
// function in random orders. Coverage: these pass.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, usd, runToEnd, WORKER_STAGES } from './helpers/jobs-db';
import {
  claimNextStage, finishStage, failAttempt, reportRefusal, renewLease, readJob, approveTimeline, discardTimeline,
  expireLeases, sweepStaleJobs, unblockJobs, type Claim, type WorkerStage,
} from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('jvstale')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(credits) });

async function snapshot(jobId: string) {
  const q = async (sql: string) => (await t.pool.query(sql, [jobId])).rows;
  return {
    job: await q(`select state, stage, fence, lease_holder, lease_expires_at, end_reason, discarded_at from jobs where id = $1`),
    stages: await q(`select stage, result_ref, finished_attempt from job_stages where job_id = $1 order by stage`),
    attempts: await q(`select stage, attempt_no, outcome, error from job_attempts where job_id = $1 order by id`),
    res: await q(`select stage, state from reservations where job_id = $1 order by id`),
    entries: await q(`select stage, kind, credits::int from ledger_entries where job_id = $1 order by id`),
    costLog: await q(`select stage, attempt, borne_by from cost_log where job_id = $1 order by id`),
    alerts: await q(`select kind from alerts where job_id = $1 order by id`),
  };
}

/** Every write a holder can make, with the given claim data; all must be refused and change nothing. */
async function allHolderWrites(jobId: string, fence: number, stage: WorkerStage, now: Date) {
  return [
    await renewLease(t.pool, { jobId, fence, now }, config),
    await finishStage(t.pool, { jobId, fence, stage, resultRef: 'stale', cost: cost(3), now }),
    await failAttempt(t.pool, { jobId, fence, stage, error: 'stale', cost: cost(1), now }, config),
    await reportRefusal(t.pool, { jobId, fence, stage, reason: 'stale', now }),
  ];
}

describe('jobs verify: stale writes', () => {
  it('right fence, wrong stage; old fence; fence from the future: refused, nothing changes', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'a', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish' }) }); // screen, fence 1
    const c = await claimNextStage(t.pool, { workerId: 'b', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    expect(c).toMatchObject({ stage: 'timeline', fence: 2 });
    const before = await snapshot(job.id);
    for (const stage of WORKER_STAGES.filter((s) => s !== 'timeline')) {
      const r = (await allHolderWrites(job.id, c!.fence, stage, clock.now())).slice(1);
      expect(r.every((x) => !x.ok && x.reason === 'wrong_stage'), stage).toBe(true);
    }
    for (const fence of [0, 1, 3, 99]) {
      for (const r of await allHolderWrites(job.id, fence, 'timeline', clock.now())) expect(r).toMatchObject({ ok: false, reason: 'not_current' });
    }
    expect(await snapshot(job.id)).toEqual(before);
  });

  it('after the job ended done, failed, refused or discarded: every holder write with the last fence is refused', async () => {
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000, manualCap: 10_000 });
    const ends: Record<string, string> = {};

    // done: hold the check stage's claim, then let it finish properly, then write again with it.
    const d = await newJob(t.pool, C.channelIds[0], clock);
    let last: Claim | null = null;
    for (let i = 0; i < 6; i++) {
      const s = await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: d.id, behaviour: () => ({ do: 'finish' }) });
      last = s.claim;
    }
    ends[d.id] = 'done';

    // failed (third failure)
    const f = await newJob(t.pool, C.channelIds[0], clock);
    let fc: Claim | null = null;
    for (let i = 0; i < 3; i++) fc = (await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: f.id, behaviour: () => ({ do: 'fail' }) })).claim;
    ends[f.id] = 'failed';

    // refused
    const r = await newJob(t.pool, C.channelIds[0], clock);
    const rc = (await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: r.id, behaviour: () => ({ do: 'refuse', reason: 'no' }) })).claim;
    ends[r.id] = 'refused';

    // discarded: the timeline's claim, then the creator discards
    const m = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: m.id, behaviour: () => ({ do: 'finish' }) });
    const mc = (await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: m.id, behaviour: () => ({ do: 'finish' }) })).claim;
    expect((await discardTimeline(t.pool, { jobId: m.id, creatorId: C.creatorId })).ok).toBe(true);
    ends[m.id] = 'done';

    for (const [jobId, claim] of [[d.id, last], [f.id, fc], [r.id, rc], [m.id, mc]] as const) {
      expect((await readJob(t.pool, jobId))!.state).toBe(ends[jobId]);
      const before = await snapshot(jobId);
      for (const stage of WORKER_STAGES) {
        for (const res of await allHolderWrites(jobId, claim!.fence, stage, clock.now())) expect(res).toMatchObject({ ok: false, reason: 'not_current' });
      }
      // Phase 2: approve and discard now require the signed-in creator. The owner's own approval and
      // discard of an ended job must still be refused (a stranger's is refused for ownership anyway).
      expect(await approveTimeline(t.pool, { jobId, approvedTimelineRef: 'x', creatorId: C.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_approval' });
      expect(await discardTimeline(t.pool, { jobId, creatorId: C.creatorId })).toMatchObject({ ok: false, reason: 'not_waiting_approval' });
      expect(await claimNextStage(t.pool, { workerId: 'z', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: jobId }, config)).toBeNull();
      await expireLeases(t.pool, { now: new Date(clock.now().getTime() + 86_400_000) }, config);
      await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 86_400_000) }, ledgerTestConfig({ reservationMaxAgeSeconds: 600 }));
      expect(await snapshot(jobId), jobId).toEqual(before);
    }
  });
});

describe('jobs verify: no generation before approval in the manual flow (REQ-PROD-19, REQ-TECH-50)', () => {
  it('random sequences of every function never claim or reserve a generation stage of a manual job before approval', async () => {
    const GEN = new Set(['scene_code', 'voice', 'render', 'check']);
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = seeded(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
      const clock = new FakeClock();
      const C = await makeCreator(t.pool, { manualCap: 10_000, autopilotCap: 10_000 });
      const other = await makeCreator(t.pool, { manualCap: 10_000 });
      const job = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
      let held: Claim | null = null;
      let approved = false;
      for (let step = 0; step < 60 && !approved; step++) {
        const op = pick(['claim', 'claimAny', 'finish', 'finishWrong', 'fail', 'renew', 'expire', 'sweep', 'unblock', 'approveOther', 'discardOther', 'tick', 'approve'] as const);
        const now = clock.now();
        switch (op) {
          case 'claim':
          case 'claimAny': {
            const c = await claimNextStage(t.pool, { workerId: `w${step}`, now, worstCaseMicros: flatWorstCase(20), onlyJobId: op === 'claim' ? job.id : undefined }, config);
            if (c && c.jobId === job.id) held = c;
            if (c && c.jobId !== job.id) await finishStage(t.pool, { jobId: c.jobId, fence: c.fence, stage: c.stage, resultRef: 'o', cost: cost(1), now });
            break;
          }
          case 'finish':
            if (held) await finishStage(t.pool, { jobId: job.id, fence: held.fence, stage: held.stage, resultRef: `r${step}`, cost: cost(2), now });
            break;
          case 'finishWrong':
            if (held) await finishStage(t.pool, { jobId: job.id, fence: held.fence, stage: pick(['scene_code', 'voice', 'render', 'check'] as const), resultRef: 'x', cost: cost(2), now });
            break;
          case 'fail':
            if (held) await failAttempt(t.pool, { jobId: job.id, fence: held.fence, stage: held.stage, error: 'e', now }, config);
            break;
          case 'renew':
            if (held) await renewLease(t.pool, { jobId: job.id, fence: held.fence, now }, config);
            break;
          case 'expire':
            await expireLeases(t.pool, { now }, config);
            break;
          case 'sweep':
            await sweepStaleJobs(t.pool, { now }, ledgerTestConfig({ reservationMaxAgeSeconds: 6 * 3600 }));
            break;
          case 'unblock':
            await unblockJobs(t.pool, { jobId: job.id });
            break;
          case 'approveOther':
            await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'evil', creatorId: other.creatorId });
            break;
          case 'discardOther':
            await discardTimeline(t.pool, { jobId: job.id, creatorId: other.creatorId });
            break;
          case 'tick':
            clock.advance(Math.floor(rnd() * 90));
            break;
          case 'approve':
            if ((await readJob(t.pool, job.id))!.state === 'waiting_approval') {
              approved = (await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'ok', creatorId: C.creatorId })).ok;
            }
            break;
        }
        if (!approved) {
          const gen = await t.pool.query(
            `select (select count(*) from job_attempts where job_id = $1 and stage = any($2))::int as attempts,
                    (select count(*) from reservations where job_id = $1 and stage = any($2))::int as reservations`,
            [job.id, [...GEN]],
          );
          expect(gen.rows[0], `seed ${seed} step ${step} op ${op}`).toEqual({ attempts: 0, reservations: 0 });
          const j = (await readJob(t.pool, job.id))!;
          expect(GEN.has(j.stage ?? ''), `seed ${seed} step ${step}`).toBe(false);
        }
      }
    }
  });
});
