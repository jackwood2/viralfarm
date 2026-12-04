// Verifier, phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): the database guards of
// supabase/migrations/20261204040100_jobs_guards_and_events.sql (commit 9c60f81), attacked past the Implementer's
// tests: the deferred "a running job has an open attempt" constraint triggers under every ordering inside one
// transaction and under concurrent claims; the wait-for-budget guard; the bound on a late worker's cost; the sweep's
// offset of a spend written after a failed job ended, with sweeps racing each other and a settle.
//
// Tests named FAULT fail now, for the reason in their title. The rest pass.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, ledgerImplies, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, usd, jobRecordedCredits, type Behaviour } from './helpers/jobs-db';
import {
  claimNextStage, readJob, expireLeases, sweepStaleJobs, finishStage, discardWaitingJob, releaseEndedJobsHolds,
} from '../lib/jobs';
import { reserve, settle, stageOperationKey } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v4jobsguards', { poolSize: 30 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 3 });

/** The message of the last refusal inOneTx saw. */
let lastMessage = '';
/** Runs statements in one transaction on a fresh connection; returns 'committed' or the error code. */
async function inOneTx(statements: (string | [string, unknown[]])[]): Promise<string> {
  const c = await t.connect();
  try {
    await c.query('begin');
    for (const s of statements) {
      if (typeof s === 'string') await c.query(s);
      else await c.query(s[0], s[1]);
    }
    await c.query('commit');
    return 'committed';
  } catch (e) {
    await c.query('rollback').catch(() => {});
    lastMessage = (e as Error).message;
    return (e as { code?: string }).code ?? String(e);
  } finally {
    await c.end();
  }
}

/** Every running job without an open attempt for its fence and stage (must always be empty). */
async function runningWithoutAttempt(db: pg.Pool): Promise<string[]> {
  const r = await db.query(
    `select j.id from jobs j where j.state = 'running' and not exists (
       select 1 from job_attempts a where a.job_id = j.id and a.fence = j.fence and a.stage = j.stage and a.outcome is null)`,
  );
  return r.rows.map((x) => x.id);
}

describe('verify4: a running job has an open attempt for its claim (deferred constraint triggers, REQ-TECH-48)', () => {
  it('ending the open attempt of a running job by hand is refused at commit, in either order with other changes', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const claim = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(10) }, config);
    expect(claim?.stage).toBe('screen');
    const endIt = [`update job_attempts set outcome = 'failed', ended_at = now() where job_id = $1 and outcome is null`, [job.id]] as [string, unknown[]];
    // alone
    expect(await inOneTx([endIt])).toBe('23514');
    expect(lastMessage).toMatch(/no open attempt/);
    // with an unrelated change to the job after it (the jobs trigger and the attempts trigger both fire)
    expect(await inOneTx([endIt, [`update jobs set lease_expires_at = lease_expires_at + interval '1 second' where id = $1`, [job.id]]])).toBe('23514');
    // asked to check at once
    expect(await inOneTx(['set constraints all immediate', endIt])).toBe('23514');
    // the defined move: end the attempt, then requeue the job (expireLeases' order), and the other order
    expect(await inOneTx([[`update jobs set state = 'queued', lease_holder = null, lease_expires_at = null where id = $1`, [job.id]], endIt])).toBe('committed');
    const j = (await readJob(t.pool, job.id))!;
    expect(j.state).toBe('queued');
    expect(await runningWithoutAttempt(t.pool)).toEqual([]);
  });

  it('putting a job to running by hand is accepted only with an open attempt for the new fence, and that attempt counts', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const job = await newJob(t.pool, C.channelIds[0], new FakeClock());
    const toRunning = [`update jobs set state = 'running', fence = 1, lease_holder = 'h', lease_expires_at = now() + interval '1 minute' where id = $1`, [job.id]] as [string, unknown[]];
    const stage = [`insert into job_stages (job_id, stage, first_claimed_at) values ($1, 'screen', now()) on conflict do nothing`, [job.id]] as [string, unknown[]];
    const attempt = (fence: number, outcome: string | null) =>
      [`insert into job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at, outcome, ended_at)
         values ($1, 'screen', 1, $2, 'hand', now(), $3::text, case when $3::text is null then null else now() end)`, [job.id, fence, outcome]] as [string, unknown[]];
    // an attempt for another fence, or one already ended, is not enough (refused by the deferred check at commit)
    expect(await inOneTx([toRunning, stage, attempt(7, null)])).toBe('23514');
    expect(lastMessage).toMatch(/no open attempt/);
    expect(await inOneTx([toRunning, stage, attempt(1, 'failed')])).toBe('23514');
    expect(lastMessage).toMatch(/no open attempt/);
    // the job to running first, its attempt after: accepted (the check is at commit)
    expect(await inOneTx([toRunning, stage, attempt(1, null)])).toBe('committed');
    expect((await readJob(t.pool, job.id))!.attemptsAtStage).toBe(1);
  });

  it('a stage moved on while the job stays running (attempt left at the old stage) is refused', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const claim = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(10) }, config);
    const r = await inOneTx([
      [`update job_stages set finished_at = now(), result_ref = 'x', finished_attempt = 1 where job_id = $1 and stage = 'screen'`, [job.id]],
      [`update jobs set stage = 'timeline' where id = $1`, [job.id]],
    ]);
    expect(r).not.toBe('committed');
    expect((await readJob(t.pool, job.id))!).toMatchObject({ state: 'running', stage: 'screen' });
    void claim;
  });

  it('concurrent claims, finishes, failures, stalls, lease expiry and sweeps (8 workers, 3 creators, 24 jobs, 3 seeds): no deadlock, no refusal from the new triggers, every running job has its open attempt, no stage past 3 attempts', async () => {
    for (const seed of [1, 2, 3]) {
      let s = seed * 7919;
      const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      const clock = new FakeClock();
      const creators = await Promise.all([0, 1, 2].map(() => makeCreator(t.pool, { autopilotCap: 2_000, manualCap: 2_000, activePlan: true })));
      const jobs: string[] = [];
      for (const C of creators) for (let i = 0; i < 8; i++) jobs.push((await newJob(t.pool, C.channelIds[0], clock, { flow: 'autopilot' })).id);
      const errors: string[] = [];
      const pick = (): Behaviour => {
        const x = rnd();
        return x < 0.85 ? { do: 'finish', costCredits: 1 + Math.floor(rnd() * 60) } : x < 0.95 ? { do: 'fail' } : { do: 'stall' };
      };
      const worker = async (w: number) => {
        for (let step = 0; step < 40; step++) {
          try {
            const r = await workerStep(t.pool, { workerId: `s${seed}w${w}`, clock, config, worstCaseCredits: 50, behaviour: () => pick() });
            if (!r.claim && rnd() < 0.5) clock.advance(30);
          } catch (e) {
            errors.push(`worker: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`);
          }
        }
      };
      const sweeper = async () => {
        for (let i = 0; i < 20; i++) {
          try {
            await expireLeases(t.pool, { now: clock.now() }, config);
            await sweepStaleJobs(t.pool, { now: clock.now() }, ledgerTestConfig());
          } catch (e) {
            errors.push(`sweeper: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`);
          }
          clock.advance(4);
          await new Promise((r) => setTimeout(r, 5));
        }
      };
      await Promise.all([...Array.from({ length: 8 }, (_, w) => worker(w)), sweeper(), sweeper()]);
      expect(errors, `seed ${seed}`).toEqual([]);
      expect(await runningWithoutAttempt(t.pool)).toEqual([]);
      const over = await t.pool.query(`select job_id, stage, count(*)::int as n from job_attempts group by 1, 2 having count(*) > 3`);
      expect(over.rows).toEqual([]);
      for (const C of creators) {
        const counted = await t.pool.query(`select period_start::text as p from cap_periods p join budget_caps c on c.id = p.cap_id where c.creator_id = $1`, [C.creatorId]);
        for (const { p } of counted.rows) {
          const want = await ledgerImplies(t.pool, C.channelIds[0], 'autopilot', p);
          const got = await t.pool.query(
            `select p.spent_credits::int as spent, p.reserved_credits::int as reserved from cap_periods p join budget_caps c on c.id = p.cap_id
              where c.channel_id = $1 and c.kind = 'autopilot' and p.period_start = $2`, [C.channelIds[0], p]);
          if (got.rows.length) expect({ spent: got.rows[0].spent, reserved: got.rows[0].reserved }, `seed ${seed}`).toEqual({ spent: want.spent, reserved: want.reserved });
        }
      }
      const states = await t.pool.query(`select state, end_code, count(*)::int as n from jobs where id = any($1::uuid[]) group by 1, 2 order by 1, 2`, [jobs]);
      console.log(`[jobs-verify4] stress seed ${seed}:`, JSON.stringify(states.rows));
    }
  });
});

describe('verify4: the wait-for-budget mark (F6, REQ-TECH-45, 55)', () => {
  it('concurrent claims on tight caps while the caps are raised and lowered (the guarded mark and its savepoint): no error escapes a claim, and after a wake no job is marked waiting for credits that fit', async () => {
    for (const seed of [11, 12]) {
      let s = seed * 104729;
      const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      const clock = new FakeClock();
      const creators = await Promise.all([0, 1].map(() => makeCreator(t.pool, { autopilotCap: 120 })));
      for (const C of creators) for (let i = 0; i < 5; i++) await newJob(t.pool, C.channelIds[0], clock);
      const errors: string[] = [];
      const worker = async (w: number) => {
        for (let step = 0; step < 30; step++) {
          try {
            await workerStep(t.pool, { workerId: `b${seed}w${w}`, clock, config, worstCaseCredits: 50, behaviour: () => ({ do: 'finish', costCredits: 1 + Math.floor(rnd() * 40) }) });
          } catch (e) {
            errors.push(`worker: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`);
          }
        }
      };
      const capper = async () => {
        for (let i = 0; i < 30; i++) {
          const C = creators[Math.floor(rnd() * creators.length)];
          const cap = 40 + Math.floor(rnd() * 400);
          await t.pool.query(`update budget_caps set cap_credits = $1 where creator_id = $2 and kind = 'autopilot'`, [cap, C.creatorId]).catch((e) => errors.push(`cap: ${e.message}`));
          await new Promise((r) => setTimeout(r, 3));
        }
      };
      await Promise.all([...Array.from({ length: 6 }, (_, w) => worker(w)), capper()]);
      expect(errors, `seed ${seed}`).toEqual([]);
      await expireLeases(t.pool, { now: clock.now() }, config);
      const wrong = await t.pool.query(
        `select j.id, j.blocked_requested_credits as req, c.cap_credits - coalesce(p.spent_credits + p.reserved_credits, 0) as left
           from jobs j join budget_caps c on c.channel_id = j.channel_id and c.kind = j.flow
           left join cap_periods p on p.cap_id = c.id and p.period_start = j.blocked_period
          where j.state = 'queued' and j.blocked_at is not null and j.blocked_requested_credits <= c.cap_credits - coalesce(p.spent_credits + p.reserved_credits, 0)`,
      );
      expect(wrong.rows, `seed ${seed}`).toEqual([]);
      const marks = await t.pool.query(`select count(*)::int as n from job_events e join jobs j on j.id = e.job_id where j.creator_id = any($1::uuid[]) and e.kind = 'budget_wait_started'`, [creators.map((c) => c.creatorId)]);
      console.log(`[jobs-verify4] tight-cap stress seed ${seed}: waits started`, marks.rows[0].n);
      expect(marks.rows[0].n, 'the stress reached the wait-for-budget path').toBeGreaterThan(0);
    }
  });

  it('a hand-made mark at screen, at a stage that holds a reservation, or asking no more than the cap has left, is refused', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 1_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const mark = (requested: number, shortfall = 1) =>
      [`update jobs set blocked_at = now(), blocked_shortfall_credits = $2, blocked_cap_credits = 1000, blocked_requested_credits = $3,
               blocked_period = date_trunc('month', now() at time zone 'UTC')::date where id = $1`, [job.id, shortfall, requested]] as [string, unknown[]];
    expect(await inOneTx([mark(5_000)])).toBe('23514'); // at screen
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    expect((await readJob(t.pool, job.id))!.stage).toBe('timeline');
    expect(await inOneTx([mark(1_000)])).toBe('23514'); // fits what is left (1,000)
    expect(await inOneTx([mark(1_001, 2)])).toBe('23514'); // shortfall larger than it is short by
    // a stage whose reservation exists is not waiting
    await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(10), jobId: job.id, stage: 'timeline', operationKey: stageOperationKey(job.id, 'timeline') });
    expect(await inOneTx([mark(5_000)])).toBe('23514');
  });

  // The migration's header says so itself: "A hand-made mark at a charged stage that asks for more than the cap has
  // left is accepted, and its job can then be discarded, as a real one can." REQ-TECH-45: "any other change is refused
  // ... by the database, including a change made directly in SQL that ... ends a job without its stages' results".
  // The job below never asked for budget it lacked (its stage's worst case is 10 credits against 1,000 left).
  it('FAULT (low, F6 narrowed, not closed): by direct SQL a job past screening, never refused any budget, is marked "waiting" by asking for more than its cap has left, then discarded done without its stages\' results', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 1_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    const r = await inOneTx([
      [`update jobs set blocked_at = now(), blocked_shortfall_credits = 1, blocked_cap_credits = 1000, blocked_requested_credits = 1001,
               blocked_period = date_trunc('month', now() at time zone 'UTC')::date where id = $1`, [job.id]],
    ]);
    const d = r === 'committed' ? await discardWaitingJob(t.pool, { jobId: job.id, creatorId: C.creatorId }) : { ok: false };
    const j = (await readJob(t.pool, job.id))!;
    console.log('[jobs-verify4] hand-made mark:', r, 'discard:', JSON.stringify(d), 'state:', j.state, 'stage:', j.stage);
    expect(j.state, 'the database should not let a hand-made mark end a job that never waited').not.toBe('done');
  });
});

describe('verify4: a late worker\'s cost (REQ-TECH-47 as amended)', () => {
  it('the bound is the worst case the stage\'s FIRST claim reserved, not a later claim\'s figure; logged once however often the late worker reports', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
    const first = await claimNextStage(t.pool, { workerId: 'late', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(30) + 1234 }, config);
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const second = await claimNextStage(t.pool, { workerId: 'next', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(80) }, config);
    expect(second?.attempt).toBe(2);
    for (let i = 0; i < 3; i++) {
      const r = await finishStage(t.pool, {
        jobId: job.id, fence: first!.fence, token: first!.token, stage: 'timeline', resultRef: 'x', now: clock.now(),
        cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(1_000) },
      });
      expect(r).toMatchObject({ ok: false });
    }
    const rows = await t.pool.query(`select cost_micros::int as c, charged_micros::int as ch from cost_log where job_id = $1 and operation_key like '%:late'`, [job.id]);
    // the stage's worst case in micros, exactly (not rounded up to whole credits)
    expect(rows.rows).toEqual([{ c: usd(30) + 1234, ch: 0 }]);
    const al = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'late_cost_over_worst_case'`, [job.id]);
    expect(al.rows[0].n).toBe(1);
  });

  // REQ-TECH-47 (amended after phase 3, F4): a late worker's reported cost is written "at no more than the stage's
  // worst-case cost; a reported figure above that is written at the worst case and an alert carries the figure
  // reported". The reason given for the amendment: "a worker that has lost its claim must not be able to write an
  // unbounded cost". Screening is never reserved (REQ-PROD-53), so lib/jobs keeps no worst case for it and logs a
  // late screening cost as reported, with no bound and no alert (the code's comment says so).
  it('FAULT (low): a late worker at the screen stage writes a cost of any size to the cost log, unbounded and with no alert', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    const claim = await claimNextStage(t.pool, { workerId: 'late', now: clock.now(), onlyJobId: job.id, worstCaseMicros: () => usd(10) }, config);
    expect(claim?.stage).toBe('screen');
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const huge = 10_000_000_000_000; // ten million dollars, in millionths
    await finishStage(t.pool, {
      jobId: job.id, fence: claim!.fence, token: claim!.token, stage: 'screen', resultRef: 'x', now: clock.now(),
      cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: huge },
    });
    const rows = await t.pool.query(`select cost_micros::bigint as c from cost_log where job_id = $1 and operation_key like '%:late'`, [job.id]);
    const al = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'late_cost_over_worst_case'`, [job.id]);
    console.log('[jobs-verify4] late screening cost logged:', rows.rows, 'alerts:', al.rows[0].n);
    expect(Number(rows.rows[0]?.c ?? 0), 'a late screening cost should be bounded like every other stage\'s').toBeLessThan(huge);
  });
});

describe('verify4: the sweep offsets a spend written after a failed job ended (REQ-TECH-25)', () => {
  async function failedJobWithStraySpends(n: number) {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, C.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: `w${i}`, clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'fail' }) });
    expect((await readJob(t.pool, job.id))!.state).toBe('failed');
    for (let i = 0; i < n; i++) {
      const key = stageOperationKey(job.id, `late-${i}`);
      await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(9), jobId: job.id, stage: `late-${i}`, operationKey: key });
      await settle(t.pool, { operationKey: key, actualCostMicros: usd(9) });
    }
    return { C, job };
  }

  it('six sweeps at once (two rounds, 3 stray spends each time): each spend offset exactly once, one alert, counters equal the ledger', async () => {
    for (let round = 0; round < 2; round++) {
      const { C, job } = await failedJobWithStraySpends(3);
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(27);
      const results = await Promise.all(Array.from({ length: 6 }, () => releaseEndedJobsHolds(t.pool, {}, ledgerTestConfig())));
      expect(results.flatMap((r) => r.errors)).toEqual([]);
      expect(results.filter((r) => r.released.includes(job.id))).toHaveLength(1);
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
      const rel = await t.pool.query(`select offsets_entry_id, count(*)::int as n from ledger_entries where job_id = $1 and kind = 'release' group by 1`, [job.id]);
      expect(rel.rows.every((r) => r.n === 1)).toBe(true);
      expect(rel.rows).toHaveLength(3);
      const al = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'ended_job_held_budget'`, [job.id]);
      expect(al.rows[0].n).toBe(1);
      const p = await t.pool.query(`select period_start::text as p from ledger_entries where job_id = $1 limit 1`, [job.id]);
      const want = await ledgerImplies(t.pool, C.channelIds[0], 'autopilot', p.rows[0].p);
      const got = await t.pool.query(`select spent_credits::int as s, reserved_credits::int as r from cap_periods pp join budget_caps c on c.id = pp.cap_id where c.channel_id = $1 and c.kind = 'autopilot' and pp.period_start = $2`, [C.channelIds[0], p.rows[0].p]);
      expect({ spent: got.rows[0].s, reserved: got.rows[0].r }).toEqual({ spent: want.spent, reserved: want.reserved });
    }
  });

  it('a sweep racing a settle of another stray spend: whatever the order, after one more sweep the job contributes zero', async () => {
    for (let i = 0; i < 5; i++) {
      const { C, job } = await failedJobWithStraySpends(1);
      const key = stageOperationKey(job.id, 'racing');
      await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(4), jobId: job.id, stage: 'racing', operationKey: key });
      await Promise.all([
        releaseEndedJobsHolds(t.pool, {}, ledgerTestConfig()),
        settle(t.pool, { operationKey: key, actualCostMicros: usd(4) }).catch(() => null),
        releaseEndedJobsHolds(t.pool, {}, ledgerTestConfig()),
      ]);
      await releaseEndedJobsHolds(t.pool, {}, ledgerTestConfig());
      expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
      const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [job.id]);
      expect(open.rows[0].n).toBe(0);
    }
  });

  it('a done job\'s later spend is kept (a done job keeps what it was charged); a refused job\'s is offset', async () => {
    const C = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const done = await newJob(t.pool, C.channelIds[0], clock);
    for (let i = 0; i < 10; i++) {
      const r = await workerStep(t.pool, { workerId: `d${i}`, clock, config, onlyJobId: done.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
      if (!r.claim) break;
    }
    expect((await readJob(t.pool, done.id))!.state).toBe('done');
    const before = await jobRecordedCredits(t.pool, done.id);
    const k1 = stageOperationKey(done.id, 'after');
    await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(3), jobId: done.id, stage: 'after', operationKey: k1 });
    await settle(t.pool, { operationKey: k1, actualCostMicros: usd(3) });
    const refused = await newJob(t.pool, C.channelIds[0], clock);
    await workerStep(t.pool, { workerId: 'r', clock, config, onlyJobId: refused.id, behaviour: () => ({ do: 'refuse', reason: 'no' }) });
    expect((await readJob(t.pool, refused.id))!.state).toBe('refused');
    const k2 = stageOperationKey(refused.id, 'after');
    await reserve(t.pool, { channelId: C.channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(3), jobId: refused.id, stage: 'after', operationKey: k2 });
    await settle(t.pool, { operationKey: k2, actualCostMicros: usd(3) });
    await releaseEndedJobsHolds(t.pool, {}, ledgerTestConfig());
    expect(await jobRecordedCredits(t.pool, done.id)).toBe(before + 3);
    expect(await jobRecordedCredits(t.pool, refused.id)).toBe(0);
  });
});
