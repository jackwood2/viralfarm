// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): the phase-1 random run
// (tests/jobs-verify-fuzz.spec.ts) extended across both layers after the fix rounds: waiting for budget
// (REQ-TECH-55) with wakes, cap LOWERINGS as well as raises, month turns, discards of waiting jobs,
// revisions (REQ-PROD-54), and the backstop. Invariants added: no finished job ever loses its spend;
// every waiting job is correctly waiting after a wake (its cap not raised past what refused it, its
// period not turned); a done job is charged exactly its finished charged stages.
//
// Phase-1 description: a long seeded random run
// of fake workers on their own connections, across several creators and channels, that claim, renew,
// finish, fail, refuse, stall, die (connection closed) and crash mid-finish (backend terminated),
// with leases running out, approvals, discards, unblocks, cap raises, lease expiry and the backstop
// sweep mixed in, all under a clock the test moves. After every batch the invariants below are
// checked; at the end every job is driven to an end state, to show nothing is stuck.
//
// Replay a failing run: the seed is in the test name and every message.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, seeded, type LedgerTestDb, type CreatorFixture } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, usd } from './helpers/jobs-db';
import {
  createJob, claimNextStage, renewLease, finishStage, failAttempt, reportRefusal, approveTimeline, discardTimeline,
  expireLeases, sweepStaleJobs, unblockJobs, discardWaitingJob, wakeWaitingJobs, stagesFor, JobsError, type Claim, type WorkerStage,
} from '../lib/jobs';
import { checkStoredTotals, setCap } from '../lib/ledger';
import { randomUUID } from 'node:crypto';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v2fuzz', { poolSize: 30 })));
afterAll(async () => t?.drop());

const MAX = 2;
const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: MAX });
const ledger = ledgerTestConfig({ reservationMaxAgeSeconds: 900 });
const CHARGED: WorkerStage[] = ['timeline', 'scene_code', 'voice', 'render', 'check'];
const ALL: WorkerStage[] = ['screen', ...CHARGED];
const WORST: Record<WorkerStage, number> = { screen: 5, timeline: 10, scene_code: 60, voice: 25, render: 40, check: 30 };

interface Worker {
  id: string;
  conn: pg.Client;
  pid: number;
  held: Claim | null;
}

async function newConn(): Promise<{ conn: pg.Client; pid: number }> {
  const conn = await t.connect();
  const { rows } = await conn.query('select pg_backend_pid() as pid');
  return { conn, pid: rows[0].pid };
}

/** Everything the invariants need, read in one pass. Returns a list of violations (empty when fine). */
async function invariants(now: Date, creators: CreatorFixture[]): Promise<string[]> {
  const bad: string[] = [];
  const q = async (sql: string, params: unknown[] = []) => (await t.pool.query(sql, params)).rows;

  // Two live leases on one job / a running job without exactly one open attempt at its fence.
  for (const r of await q(`select j.id, j.state, j.fence, j.lease_holder,
                                  (select count(*) from job_attempts a where a.job_id = j.id and a.outcome is null)::int as open,
                                  (select a.fence from job_attempts a where a.job_id = j.id and a.outcome is null) as open_fence
                             from jobs j`)) {
    if (r.state === 'running' && (r.open !== 1 || Number(r.open_fence) !== Number(r.fence) || !r.lease_holder)) bad.push(`running job ${r.id}: ${JSON.stringify(r)}`);
    if (r.state !== 'running' && r.open !== 0) bad.push(`job ${r.id} is ${r.state} with ${r.open} open attempts`);
  }
  // The per-creator limit.
  for (const r of await q(`select creator_id, count(*)::int as n from jobs where state = 'running' group by creator_id having count(*) > $1`, [MAX])) {
    bad.push(`creator ${r.creator_id} has ${r.n} running`);
  }
  // No stage finished twice; never more than three attempts at a stage.
  for (const r of await q(`select job_id, stage, count(*)::int as n, count(*) filter (where outcome = 'finished')::int as f
                             from job_attempts group by job_id, stage having count(*) > 3 or count(*) filter (where outcome = 'finished') > 1`)) {
    bad.push(`stage ${r.job_id}/${r.stage}: ${r.n} attempts, ${r.f} finished`);
  }
  // A finished stage row whose finishing attempt did not end 'finished' (a result from a stale worker).
  for (const r of await q(`select s.job_id, s.stage from job_stages s where s.result_ref is not null and not exists
                             (select 1 from job_attempts a where a.job_id = s.job_id and a.stage = s.stage and a.outcome = 'finished' and a.attempt_no = s.finished_attempt)`)) {
    bad.push(`stage ${r.job_id}/${r.stage} has a result not from its finished attempt`);
  }
  // Done jobs: every stage of its kind and flow has its result (unless discarded), it is charged exactly
  // its finished charged stages, nothing offset, nothing open; and its recorded spend never changes once done.
  for (const r of await q(`select j.id, j.flow, j.kind, j.discarded_at is not null as discarded,
                                  array(select stage from job_stages s where s.job_id = j.id and s.result_ref is not null order by stage) as results,
                                  array(select stage from ledger_entries e where e.job_id = j.id and e.kind = 'spend' order by stage) as spends,
                                  (select count(*) from ledger_entries e where e.job_id = j.id and e.kind = 'release')::int as releases,
                                  (select count(*) from reservations r where r.job_id = j.id and r.state = 'open')::int as open,
                                  coalesce((select sum(credits) from ledger_entries e where e.job_id = j.id), 0)::int as recorded
                             from jobs j where j.state = 'done'`)) {
    const all = stagesFor(r.flow, r.kind).filter((x) => x !== 'approval');
    if (!r.discarded && JSON.stringify([...r.results].sort()) !== JSON.stringify([...all].sort())) bad.push(`done job ${r.id} results ${r.results}`);
    const charged = [...r.results].filter((x: string) => x !== 'screen').sort();
    if (JSON.stringify([...r.spends].sort()) !== JSON.stringify(charged)) bad.push(`done job ${r.id} spends ${r.spends} but finished ${r.results}`);
    if (r.releases !== 0) bad.push(`done job ${r.id} (discarded=${r.discarded}) has ${r.releases} release entries: refunded although done`);
    if (r.open !== 0) bad.push(`done job ${r.id} has ${r.open} open reservations`);
    const seen = doneSpend.get(r.id);
    if (seen === undefined) doneSpend.set(r.id, r.recorded);
    else if (seen !== r.recorded) bad.push(`done job ${r.id} spend changed from ${seen} to ${r.recorded}`);
  }
  for (const [id] of doneSpend) {
    const s = await q(`select state from jobs where id = $1`, [id]);
    if (s[0]?.state !== 'done') bad.push(`job ${id} was done and is now ${s[0]?.state}`);
  }
  // Failed or refused jobs contribute zero.
  for (const r of await q(`select j.id, j.state, coalesce((select sum(credits) from ledger_entries e where e.job_id = j.id), 0)::int as credits,
                                  (select count(*) from reservations r where r.job_id = j.id and r.state = 'open')::int as open
                             from jobs j where j.state in ('failed', 'refused')`)) {
    if (r.credits !== 0 || r.open !== 0) bad.push(`${r.state} job ${r.id}: ${r.credits} credits, ${r.open} open reservations`);
  }
  // Waiting jobs hold nothing: no lease, no open reservation, no generation stage reserved.
  for (const r of await q(`select j.id, j.lease_holder, (select count(*) from reservations r where r.job_id = j.id and r.state = 'open')::int as open,
                                  (select count(*) from reservations r where r.job_id = j.id and r.stage in ('scene_code','voice','render','check'))::int as gen
                             from jobs j where j.state = 'waiting_approval'`)) {
    if (r.lease_holder || r.open || r.gen) bad.push(`waiting job ${r.id}: ${JSON.stringify(r)}`);
  }
  // Manual jobs never reach a generation stage without an approved timeline.
  for (const r of await q(`with recursive chain as (
                               select id as job, id, revision_of, approved_timeline_ref from jobs where flow = 'manual'
                               union all
                               select c.job, p.id, p.revision_of, p.approved_timeline_ref from jobs p join chain c on p.id = c.revision_of)
                             select j.id, j.stage, j.state from jobs j
                              where j.flow = 'manual' and j.stage in ('scene_code','voice','render','check')
                                and not exists (select 1 from chain c where c.job = j.id and c.approved_timeline_ref is not null)`)) {
    bad.push(`manual job ${r.id} at ${r.stage} (${r.state}) without an approved timeline in its chain`);
  }
  // Stored totals match the entries and reservations; recorded + reserved never above the highest cap
  // the cap has held (caps are lowered here too, and lowering only stops new reservations).
  const mism = await checkStoredTotals(t.pool);
  if (mism.length) bad.push(`stored totals mismatch: ${JSON.stringify(mism)}`);
  for (const r of await q(`select c.id, c.cap_credits::int as cap, p.spent_credits::int as spent, p.reserved_credits::int as reserved
                             from cap_periods p join budget_caps c on c.id = p.cap_id`)) {
    const hi = Math.max(capHigh.get(r.id) ?? 0, r.cap);
    capHigh.set(r.id, hi);
    if (r.spent + r.reserved > hi) bad.push(`cap ${r.id} over its highest: ${JSON.stringify(r)} > ${hi}`);
  }
  // After an expiry pass, nothing is running on a lease that has run out.
  await expireLeases(t.pool, { now }, config);
  for (const r of await q(`select id from jobs where state = 'running' and lease_expires_at <= $1`, [now])) bad.push(`job ${r.id} running on an expired lease`);
  // REQ-TECH-55: after a wake, a job still waiting has a cap not raised past what refused it and its
  // period not turned; it holds no lease and no open reservation of its stage, and has no open attempt.
  for (const r of await q(`select j.id, c.cap_credits::int as cap, j.blocked_cap_credits::int as bcap, j.blocked_period::text as bp,
                                  date_trunc('month', $1::timestamptz at time zone 'UTC')::date::text as p, j.lease_holder, j.blocked_shortfall_credits::int as short,
                                  (select count(*) from reservations x where x.job_id = j.id and x.stage = j.stage and x.state = 'open')::int as open
                             from jobs j join budget_caps c on c.channel_id = j.channel_id and c.kind = j.flow where j.blocked_at is not null`, [now])) {
    if (r.cap > r.bcap || r.p > r.bp || r.lease_holder || r.open || !(r.short > 0)) bad.push(`waiting job ${r.id} not correctly waiting: ${JSON.stringify(r)}`);
  }
  void creators;
  return bad;
}

const doneSpend = new Map<string, number>();
const capHigh = new Map<string, number>();

async function runSeed(seed: number, batches: number) {
  const rnd = seeded(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;
  const clock = new FakeClock();
  const creators: CreatorFixture[] = [];
  for (let i = 0; i < 3; i++) {
    creators.push(await makeCreator(t.pool, { channels: 2, manualCap: 60 + Math.floor(rnd() * 400), autopilotCap: 60 + Math.floor(rnd() * 400) }));
  }
  const channels = creators.flatMap((c) => c.channelIds.map((ch) => ({ ch, creator: c })));
  const workers: Worker[] = [];
  for (let i = 0; i < 6; i++) workers.push({ id: `s${seed}-w${i}`, ...(await newConn()), held: null });
  const errors: string[] = [];
  const stats: Record<string, number> = {};
  const count = (k: string) => (stats[k] = (stats[k] ?? 0) + 1);
  const unexpected = (where: string) => (e: unknown) => {
    if (e instanceof JobsError) return count(`jobsError:${e.code}`);
    errors.push(`${where}: ${(e as Error).message} (${(e as { code?: string }).code ?? ''})`);
  };

  const workerAct = async (w: Worker, now: Date) => {
    if (!w.held) {
      const c = await claimNextStage(w.conn, { workerId: w.id, now, worstCaseMicros: (_j, s) => usd(WORST[s]) }, config);
      if (c) { w.held = c; count('claim'); } else count('claim:none');
      return;
    }
    const h = w.held;
    const base = { jobId: h.jobId, fence: h.fence, stage: h.stage, now };
    const r = rnd();
    if (r < 0.45) {
      const credits = chance(0.05) ? WORST[h.stage] + 5 : 1 + Math.floor(rnd() * WORST[h.stage]);
      const cost = { provider: 'fake', unit: 'tokens', unitsUsed: credits, costMicros: usd(credits) };
      if (chance(0.06)) {
        // Crash mid-finish: the backend is terminated while the finish's transaction runs.
        const killer = (async () => {
          await new Promise((res) => setTimeout(res, Math.floor(rnd() * 4)));
          await t.pool.query('select pg_terminate_backend($1)', [w.pid]);
        })();
        const res = await finishStage(w.conn, { ...base, resultRef: `jobs/${h.jobId}/${h.stage}/attempt-${h.attempt}`, cost }).then(
          (x) => (x.ok ? 'ok' : x.reason),
          () => 'connection killed',
        );
        await killer;
        count(`crashFinish:${res}`);
        await w.conn.end().catch(() => {});
        Object.assign(w, await newConn());
      } else {
        const res = await finishStage(w.conn, { ...base, resultRef: `jobs/${h.jobId}/${h.stage}/attempt-${h.attempt}`, cost });
        count(`finish:${res.ok ? 'ok' : res.reason}`);
      }
      w.held = null;
    } else if (r < 0.6) {
      const res = await failAttempt(w.conn, { ...base, error: 'boom', cost: { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(1) } }, config);
      count(`fail:${res.ok ? (res.jobFailed ? 'jobFailed' : 'ok') : res.reason}`);
      w.held = null;
    } else if (r < 0.62) {
      const res = await reportRefusal(w.conn, { ...base, reason: 'the model refused' });
      count(`refuse:${res.ok ? 'ok' : res.reason}`);
      w.held = null;
    } else if (r < 0.8) {
      const res = await renewLease(w.conn, { jobId: h.jobId, fence: h.fence, now }, config);
      count(`renew:${res.ok ? 'ok' : 'lost'}`);
    } else if (r < 0.95) {
      count('stall');
    } else {
      count('die');
      await w.conn.end().catch(() => {});
      Object.assign(w, await newConn());
      w.held = null;
    }
  };

  const systemAct = async (now: Date) => {
    const r = rnd();
    if (r < 0.3) {
      const { ch } = pick(channels);
      await createJob(t.pool, { channelId: ch, projectId: randomUUID(), flow: chance(0.5) ? 'manual' : 'autopilot', kind: 'first', now });
      count('create');
    } else if (r < 0.5) {
      const w = await t.pool.query(`select id, creator_id from jobs where state = 'waiting_approval' order by random() limit 1`);
      if (w.rows.length) {
        const res = chance(0.85)
          ? await approveTimeline(t.pool, { jobId: w.rows[0].id, approvedTimelineRef: 'approved.json', creatorId: w.rows[0].creator_id })
          : await discardTimeline(t.pool, { jobId: w.rows[0].id, creatorId: w.rows[0].creator_id, now });
        count(`decide:${res.ok}`);
      }
    } else if (r < 0.6) {
      await expireLeases(t.pool, { now }, config);
      count('expire');
    } else if (r < 0.7) {
      await sweepStaleJobs(t.pool, { now }, ledger);
      count('sweep');
    } else if (r < 0.8) {
      const { ch } = pick(channels);
      count(`unblock:${await unblockJobs(t.pool, { channelId: ch })}`);
    } else if (r < 0.83) {
      const { ch } = pick(channels);
      const kind = chance(0.5) ? 'manual' : 'autopilot';
      const cur = await t.pool.query(`select cap_credits::int as c from budget_caps where channel_id = $1 and kind = $2`, [ch, kind]);
      await setCap(t.pool, { channelId: ch, kind, credits: cur.rows[0].c + 100 }, ledger);
      count('raiseCap');
    } else if (r < 0.87) {
      const { ch } = pick(channels);
      const kind = chance(0.5) ? 'manual' : 'autopilot';
      const cur = await t.pool.query(`select cap_credits::int as c from budget_caps where channel_id = $1 and kind = $2`, [ch, kind]);
      await setCap(t.pool, { channelId: ch, kind, credits: Math.max(0, cur.rows[0].c - 20 - Math.floor(rnd() * 80)) }, ledger);
      count('lowerCap');
    } else if (r < 0.9) {
      const w = await t.pool.query(`select id, creator_id from jobs where blocked_at is not null order by random() limit 1`);
      if (w.rows.length) {
        const res = await discardWaitingJob(t.pool, { jobId: w.rows[0].id, creatorId: w.rows[0].creator_id, now });
        count(`discardWaiting:${res.ok ? 'ok' : res.reason}`);
      }
    } else if (r < 0.94) {
      const d = await t.pool.query(`select id, creator_id, channel_id, project_id, flow from jobs where state = 'done' and discarded_at is null order by random() limit 1`);
      if (d.rows.length) {
        const p = d.rows[0];
        await createJob(t.pool, { kind: 'revision', revisionOf: p.id, creatorId: p.creator_id, channelId: p.channel_id, projectId: p.project_id, flow: p.flow, now });
        count('revision');
      }
    } else if (r < 0.96) {
      count(`wake:${(await wakeWaitingJobs(t.pool, { now })).length}`);
    } else {
      count('idle');
    }
  };

  for (let b = 0; b < batches; b++) {
    const now = clock.now();
    const ops: Promise<unknown>[] = [];
    for (const w of workers) if (chance(0.8)) ops.push(workerAct(w, now).catch(unexpected(`worker ${w.id}`)));
    const sys = 1 + Math.floor(rnd() * 2);
    for (let k = 0; k < sys; k++) ops.push(systemAct(now).catch(unexpected('system')));
    await Promise.all(ops);
    expect(errors, `seed ${seed} batch ${b}: unexpected errors`).toEqual([]);
    const bad = await invariants(now, creators);
    const blocked = await t.pool.query(`select count(*)::int as n from jobs where blocked_at is not null and creator_id = any($1)`, [creators.map((c) => c.creatorId)]);
    stats.blockedJobBatches = (stats.blockedJobBatches ?? 0) + (blocked.rows[0].n > 0 ? 1 : 0);
    expect(bad, `seed ${seed} batch ${b}`).toEqual([]);
    const r = rnd();
    if (r < 0.015) {
      // A month turn: jump to one second past midnight UTC on the 1st of next month.
      const n = clock.now();
      const target = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1, 0, 0, 1);
      clock.advance(Math.ceil((target - n.getTime()) / 1000));
      count('monthTurn');
    } else clock.advance(r < 0.75 ? Math.floor(rnd() * 25) : r < 0.95 ? 30 + Math.floor(rnd() * 60) : 600 + Math.floor(rnd() * 600));
  }

  // Drain: no more failures; raise every cap, unblock, approve, and finish until nothing is left to do.
  for (const w of workers) w.held = null;
  await t.pool.query(`update budget_caps set cap_credits = cap_credits + 100000 where creator_id = any($1)`, [creators.map((c) => c.creatorId)]);
  let rounds = 0;
  for (; rounds < 400; rounds++) {
    clock.advance(61);
    const now = clock.now();
    await expireLeases(t.pool, { now }, config);
    for (const { ch } of channels) await unblockJobs(t.pool, { channelId: ch });
    for (const r of (await t.pool.query(`select id, creator_id from jobs where state = 'waiting_approval'`)).rows) {
      await approveTimeline(t.pool, { jobId: r.id, approvedTimelineRef: 'approved.json', creatorId: r.creator_id });
    }
    const live = await t.pool.query(`select count(*)::int as n from jobs where creator_id = any($1) and state in ('queued', 'running', 'waiting_approval')`, [creators.map((c) => c.creatorId)]);
    if (live.rows[0].n === 0) break;
    await Promise.all(workers.map(async (w) => {
      for (let k = 0; k < 4; k++) {
        const c = await claimNextStage(w.conn, { workerId: w.id, now, worstCaseMicros: (_j, s) => usd(WORST[s]) }, config);
        if (!c) return;
        await finishStage(w.conn, { jobId: c.jobId, fence: c.fence, stage: c.stage, resultRef: 'drain', cost: { provider: 'f', unit: 'u', unitsUsed: 1, costMicros: usd(1) }, now });
      }
    }).map((p) => p.catch(unexpected('drain'))));
  }
  expect(errors, `seed ${seed} drain: unexpected errors`).toEqual([]);
  const stuck = await t.pool.query(
    `select id, state, stage, blocked_at is not null as blocked from jobs where creator_id = any($1) and state not in ('done', 'failed', 'refused')`,
    [creators.map((c) => c.creatorId)],
  );
  expect(stuck.rows, `seed ${seed}: jobs not ended after ${rounds} drain rounds`).toEqual([]);
  expect(await invariants(clock.now(), creators), `seed ${seed} after drain`).toEqual([]);
  const ends = await t.pool.query(
    `select state, discarded_at is not null as discarded, count(*)::int as n from jobs where creator_id = any($1) group by 1, 2 order by 1, 2`,
    [creators.map((c) => c.creatorId)],
  );
  for (const w of workers) await w.conn.end().catch(() => {});
  console.log(`[jobs-verify2] fuzz seed ${seed}: ${batches} batches, drained in ${rounds} rounds; ends ${JSON.stringify(ends.rows)}; ops ${JSON.stringify(stats)}`);
}

describe('verify2: long seeded random run across both layers, invariants after every batch', () => {
  for (const seed of [11, 22, 33, 44, 55]) {
    it(`seed ${seed}`, async () => {
      await runSeed(seed, 150);
    });
  }
});
