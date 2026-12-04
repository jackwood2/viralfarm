// Jobs: create, claim a stage on a lease, renew, finish, fail, refuse, approve or discard, expire
// leases, sweep stuck jobs, read (REQ-TECH-45 to 51; REQ-PROD-49, 50, 56; REQ-PROD-19, 20, 52, 53).
// Tables: supabase/migrations/*_jobs.sql. Design: docs/research/job-queue-patterns.md, with the
// requirement rows winning where they differ.
//
// Rules this file keeps:
// - No transaction is open while a stage's work runs. A claim is one short transaction; the lease
//   (lease_expires_at), not a held lock, is what marks a job as taken.
// - Every write a worker makes carries the fence it claimed with, and is refused unless that fence
//   is the job's current one, the job is running, and the lease has not run out (at the `now` given).
// - Lock order: the job's row, then the creator's row (claims only), then the ledger's rows. The
//   ledger's own backstop (sweepStaleReservations) takes them the other way round; a deadlock that
//   results is detected by Postgres and the losing call is retried here.
// - Time: every function takes an optional `now`. Omitted, the database's now() is used. Tests pass
//   a clock they move by hand.
import pg from 'pg';
import {
  inTransaction,
  reserve,
  settle,
  endJob,
  logProviderCost,
  raiseAlert,
  sweepStaleReservations,
  stageOperationKey,
  loadLedgerConfig,
  type Db,
  type Tx,
  type LedgerConfig,
  type CapKind,
} from '../ledger';
import { int } from '../ledger/db';
import { loadJobsConfig, MAX_ATTEMPTS, type JobsConfig } from './config';
import { isChargedStage, nextStage, type Flow, type JobKind, type JobState, type Stage, type WorkerStage } from './stages';

export class JobsError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'config',
  ) {
    super(message);
    this.name = 'JobsError';
  }
}

export interface StageResult {
  /** Where the stage's saved result is (a storage path). */
  resultRef: string;
  /** Which attempt (1 to 3) made it. */
  attempt: number;
  finishedAt: Date;
  actualCostMicros: number;
}

export interface Job {
  id: string;
  creatorId: string;
  channelId: string;
  projectId: string;
  kind: JobKind;
  revisionOf: string | null;
  flow: Flow;
  /** The cap the job draws on: the flow decides it (REQ-TECH-45, REQ-TECH-15). */
  capKind: CapKind;
  /** Null once done. */
  stage: Stage | null;
  state: JobState;
  /** Attempts made at the current stage (0 to 3). */
  attemptsAtStage: number;
  leaseHolder: string | null;
  leaseExpiresAt: Date | null;
  fence: number;
  /** Set when the current stage's reservation was refused for lack of budget; the job waits. */
  blocked: { shortfallCredits: number; at: Date } | null;
  /** Why it failed or was refused, for the creator (REQ-PROD-50, 52). */
  endReason: string | null;
  /** Set if the creator discarded the timeline (the job is then 'done'). */
  discardedAt: Date | null;
  approvedTimelineRef: string | null;
  /** Each finished stage's saved result. */
  results: Partial<Record<WorkerStage, StageResult>>;
  createdAt: Date;
  updatedAt: Date;
}

export interface Claim {
  jobId: string;
  stage: WorkerStage;
  /** Carry this in every write for this attempt. */
  fence: number;
  /** 1, 2 or 3. */
  attempt: number;
  workerId: string;
  leaseExpiresAt: Date;
  job: Job;
}

/** A provider call's actual cost, for the cost log (REQ-TECH-24) and the settle. */
export interface StageCost {
  provider: string;
  unit: string;
  unitsUsed: number;
  costMicros: number;
}

/** Why a worker's write was refused. Nothing was changed. */
export type StaleReason = 'not_found' | 'not_current' | 'wrong_stage';

const JOB_COLUMNS = `j.id, j.creator_id, j.channel_id, j.project_id, j.kind, j.revision_of, j.flow, j.stage, j.state, j.fence,
  j.lease_holder, j.lease_expires_at, j.blocked_at, j.blocked_shortfall_credits, j.end_reason, j.discarded_at,
  j.approved_timeline_ref, j.created_at, j.updated_at,
  (select count(*) from public.job_attempts a where a.job_id = j.id and a.stage = j.stage)::int as attempts_at_stage`;

const NOW = (p: string) => `coalesce(${p}::timestamptz, now())`;

/* eslint-disable @typescript-eslint/no-explicit-any */
function toJob(r: any, stages: any[]): Job {
  const results: Partial<Record<WorkerStage, StageResult>> = {};
  for (const s of stages) {
    if (s.result_ref === null) continue;
    results[s.stage as WorkerStage] = {
      resultRef: s.result_ref, attempt: int(s.finished_attempt), finishedAt: s.finished_at, actualCostMicros: int(s.actual_cost_micros),
    };
  }
  return {
    id: r.id, creatorId: r.creator_id, channelId: r.channel_id, projectId: r.project_id, kind: r.kind, revisionOf: r.revision_of,
    flow: r.flow, capKind: r.flow, stage: r.stage, state: r.state, attemptsAtStage: int(r.attempts_at_stage),
    leaseHolder: r.lease_holder, leaseExpiresAt: r.lease_expires_at, fence: int(r.fence),
    blocked: r.blocked_at === null ? null : { shortfallCredits: int(r.blocked_shortfall_credits), at: r.blocked_at },
    endReason: r.end_reason, discardedAt: r.discarded_at, approvedTimelineRef: r.approved_timeline_ref, results,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const RETRYABLE = new Set(['40P01', '40001']); // deadlock_detected, serialization_failure

/** Is this client inside an open transaction? (Postgres refuses SAVEPOINT outside one.) */
async function inOpenTransaction(client: Tx): Promise<boolean> {
  try {
    await client.query('savepoint jobs_probe');
    await client.query('release savepoint jobs_probe');
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === '25P01') return false;
    throw e;
  }
}

/**
 * Runs fn atomically:
 * - a pool: its own transaction on one connection (the ledger's inTransaction);
 * - a client already inside the caller's transaction: under a savepoint, in that transaction;
 * - a client not in a transaction (a worker's own connection): BEGIN ... COMMIT on it.
 * When it owns the transaction, a deadlock or serialization failure is retried a few times.
 */
async function atomically<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const own = db instanceof pg.Pool ? 'pool' : (await inOpenTransaction(db)) ? 'caller' : 'client';
  if (own === 'caller') return inTransaction(db, fn);
  for (let attempt = 1; ; attempt++) {
    try {
      if (own === 'pool') return await inTransaction(db, fn);
      const client = db as Tx;
      await client.query('begin');
      try {
        const result = await fn(client);
        await client.query('commit');
        return result;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      }
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (attempt < 5 && code && RETRYABLE.has(code)) continue;
      throw e;
    }
  }
}

/** Reads one job, or null. Works with a pool or inside a transaction. */
export async function readJob(db: Db, jobId: string): Promise<Job | null> {
  const j = await db.query(`select ${JOB_COLUMNS} from public.jobs j where j.id = $1`, [jobId]);
  if (!j.rows.length) return null;
  const s = await db.query(
    `select stage, result_ref, finished_attempt, finished_at, actual_cost_micros from public.job_stages where job_id = $1`,
    [jobId],
  );
  return toJob(j.rows[0], s.rows);
}

async function mustRead(db: Db, jobId: string): Promise<Job> {
  const job = await readJob(db, jobId);
  if (!job) throw new JobsError(`no job ${jobId}`, 'not_found');
  return job;
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

export interface CreateJobInput {
  channelId: string;
  projectId: string;
  /** Manual or autopilot: decides the cap it draws on and whether it waits for approval. */
  flow: Flow;
  /** A first generation, or a revision (REQ-PROD-54) of `revisionOf` on the same project. */
  kind: JobKind;
  revisionOf?: string;
  now?: Date;
}

/** A new job, queued at the screen stage. Never rejected for the concurrency limit (REQ-PROD-56). */
export async function createJob(db: Db, input: CreateJobInput): Promise<Job> {
  if (input.flow !== 'manual' && input.flow !== 'autopilot') throw new JobsError(`unknown flow ${String(input.flow)}`, 'invalid');
  if (input.kind !== 'first' && input.kind !== 'revision') throw new JobsError(`unknown kind ${String(input.kind)}`, 'invalid');
  if ((input.kind === 'revision') !== (input.revisionOf !== undefined)) {
    throw new JobsError('a revision names the job it revises, and only a revision does', 'invalid');
  }
  return atomically(db, async (tx) => {
    const ch = await tx.query(`select creator_id from public.channels where id = $1`, [input.channelId]);
    if (!ch.rows.length) throw new JobsError(`no channel ${input.channelId}`, 'not_found');
    if (input.revisionOf !== undefined) {
      const prev = await tx.query(`select project_id, channel_id from public.jobs where id = $1`, [input.revisionOf]);
      if (!prev.rows.length) throw new JobsError(`no job ${input.revisionOf} to revise`, 'not_found');
      if (prev.rows[0].project_id !== input.projectId || prev.rows[0].channel_id !== input.channelId) {
        throw new JobsError('a revision is a new job on the same project and channel as the job it revises', 'invalid');
      }
    }
    const ins = await tx.query(
      `insert into public.jobs (creator_id, channel_id, project_id, kind, revision_of, flow, stage, state, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, 'screen', 'queued', ${NOW('$7')}, ${NOW('$7')}) returning id`,
      [ch.rows[0].creator_id, input.channelId, input.projectId, input.kind, input.revisionOf ?? null, input.flow, input.now ?? null],
    );
    return mustRead(tx, ins.rows[0].id);
  });
}

// ---------------------------------------------------------------------------------------------
// Claim (REQ-TECH-46, 48, 49; REQ-PROD-44's reservation before the stage runs)
// ---------------------------------------------------------------------------------------------

export interface ClaimInput {
  /** Who is claiming: written as the lease holder and on the attempt. */
  workerId: string;
  now?: Date;
  /** Only this job's next stage (a worker carrying on with one job). */
  onlyJobId?: string;
  /**
   * The stage's worst-case cost in millionths of a dollar (REQ-PROD-44, 48; REQ-TECH-53). Called
   * inside the claim's transaction, only for a charged stage's first attempt that has no reservation
   * yet, so it must be quick: computation from config, not a provider call.
   */
  worstCaseMicros: (job: Job, stage: WorkerStage) => number | Promise<number>;
}

/**
 * Claims the oldest claimable stage and holds it on a lease. One short transaction:
 *   1. leases that have run out are expired first (expireLeases), so a dead worker's job is claimable;
 *   2. queued, unblocked jobs, oldest first, whose creator has fewer than MAX_CONCURRENT_JOBS running;
 *   3. per candidate: its row (skipped if another claimer holds it), then its creator's row (waited
 *      for, so two claims for one creator decide one after the other and the limit holds);
 *   4. for a charged stage, its worst case is reserved on the job's cap (replayed on a later attempt,
 *      REQ-TECH-23). If refused for lack of budget, the job is marked blocked, stays queued, holds no
 *      lease and no attempt is counted; the next candidate is tried;
 *   5. the attempt is counted (REQ-TECH-48), the fence goes up by one, the lease is set.
 * Returns null when nothing is claimable.
 */
export async function claimNextStage(
  db: Db,
  input: ClaimInput,
  config: JobsConfig = loadJobsConfig(),
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<Claim | null> {
  const max = config.maxConcurrentJobs;
  if (max === undefined || !Number.isSafeInteger(max) || max < 1) {
    throw new JobsError('MAX_CONCURRENT_JOBS is not set, so no job can be claimed', 'config');
  }
  if (!input.workerId) throw new JobsError('a claim needs a workerId', 'invalid');
  await expireLeases(db, { now: input.now }, config);

  const now = input.now ?? null;
  return atomically(db, async (tx) => {
    const cands = await tx.query(
      `select j.id from public.jobs j
        where j.state = 'queued' and j.blocked_at is null and ($1::uuid is null or j.id = $1)
          and (select count(*) from public.jobs r where r.creator_id = j.creator_id and r.state = 'running') < $2
        order by j.created_at, j.seq
        limit 100`,
      [input.onlyJobId ?? null, max],
    );
    for (const { id } of cands.rows) {
      // Locks taken for a candidate that is not claimed are let go at once (rollback to savepoint),
      // so a claim never holds one creator's row while waiting for another's.
      await tx.query('savepoint claim_candidate');
      const outcome = await tryCandidate(tx, id, input, now, max, config, ledgerConfig);
      if (outcome.kind === 'claimed') {
        await tx.query('release savepoint claim_candidate');
        return outcome.claim;
      }
      await tx.query('rollback to savepoint claim_candidate');
      if (outcome.kind === 'blocked') {
        await tx.query(
          `update public.jobs set blocked_at = ${NOW('$2')}, blocked_shortfall_credits = $3
            where id = $1 and state = 'queued' and blocked_at is null`,
          [id, now, outcome.shortfallCredits],
        );
      } else if (outcome.kind === 'exhausted') {
        // Only reachable if a third attempt's end was not recorded as the job's failure; fail it now.
        const row = await tx.query(`select id, stage, fence from public.jobs where id = $1 and state = 'queued' for update`, [id]);
        if (row.rows.length) await failJob(tx, id, row.rows[0].stage, 'no attempts left', now);
      }
      await tx.query('release savepoint claim_candidate');
    }
    return null;
  });
}

type CandidateOutcome =
  | { kind: 'claimed'; claim: Claim }
  | { kind: 'skipped' }
  | { kind: 'blocked'; shortfallCredits: number }
  | { kind: 'exhausted' };

async function tryCandidate(
  tx: Tx,
  jobId: string,
  input: ClaimInput,
  now: Date | null,
  max: number,
  config: JobsConfig,
  ledgerConfig: LedgerConfig,
): Promise<CandidateOutcome> {
  const locked = await tx.query(
    `select id, creator_id, channel_id, flow, stage, fence from public.jobs
      where id = $1 and state = 'queued' and blocked_at is null
      for update skip locked`,
    [jobId],
  );
  if (!locked.rows.length) return { kind: 'skipped' };
  const row = locked.rows[0];
  await tx.query(`select 1 from public.creators where id = $1 for no key update`, [row.creator_id]);
  const running = await tx.query(`select count(*)::int as n from public.jobs where creator_id = $1 and state = 'running'`, [row.creator_id]);
  if (running.rows[0].n >= max) return { kind: 'skipped' };

  const stage = row.stage as WorkerStage;
  const prev = await tx.query(`select count(*)::int as n from public.job_attempts where job_id = $1 and stage = $2`, [jobId, stage]);
  const attempt = prev.rows[0].n + 1;
  if (attempt > config.maxAttempts) return { kind: 'exhausted' };

  if (isChargedStage(stage)) {
    const job = await mustRead(tx, jobId);
    const micros = await input.worstCaseMicros(job, stage);
    const r = await reserve(
      tx,
      { channelId: row.channel_id, capKind: row.flow as CapKind, worstCaseCostMicros: micros, jobId, stage, at: now ?? undefined },
      ledgerConfig,
    );
    if (!r.granted) return { kind: 'blocked', shortfallCredits: r.shortfallCredits };
  }

  const fence = int(row.fence) + 1;
  const upd = await tx.query(
    `update public.jobs
        set state = 'running', fence = $2, lease_holder = $3,
            lease_expires_at = ${NOW('$4')} + make_interval(secs => $5), blocked_at = null, blocked_shortfall_credits = null
      where id = $1
      returning lease_expires_at`,
    [jobId, fence, input.workerId, now, config.leaseSeconds],
  );
  await tx.query(
    `insert into public.job_stages (job_id, stage, first_claimed_at) values ($1, $2, ${NOW('$3')}) on conflict do nothing`,
    [jobId, stage, now],
  );
  await tx.query(
    `insert into public.job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, $2, $3, $4, $5, ${NOW('$6')})`,
    [jobId, stage, attempt, fence, input.workerId, now],
  );
  return {
    kind: 'claimed',
    claim: { jobId, stage, fence, attempt, workerId: input.workerId, leaseExpiresAt: upd.rows[0].lease_expires_at, job: await mustRead(tx, jobId) },
  };
}

/** Lets blocked jobs be claimed again, e.g. after the creator raised the cap or the month turned. */
export async function unblockJobs(db: Db, input: { jobId?: string; channelId?: string }): Promise<number> {
  if (!input.jobId && !input.channelId) throw new JobsError('unblock a job or a channel', 'invalid');
  const r = await db.query(
    `update public.jobs set blocked_at = null, blocked_shortfall_credits = null
      where state = 'queued' and blocked_at is not null and ($1::uuid is null or id = $1) and ($2::uuid is null or channel_id = $2)`,
    [input.jobId ?? null, input.channelId ?? null],
  );
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// The holder's writes: renew, finish, fail, refuse. Each is fenced.
// ---------------------------------------------------------------------------------------------

export interface HolderRef {
  jobId: string;
  fence: number;
  now?: Date;
}

/** REQ-TECH-46: extends the lease. Refused if the lease has already run out or was taken over. */
export async function renewLease(
  db: Db,
  input: HolderRef,
  config: JobsConfig = loadJobsConfig(),
): Promise<{ ok: true; leaseExpiresAt: Date } | { ok: false; reason: 'not_current' }> {
  const now = input.now ?? null;
  const r = await db.query(
    `update public.jobs set lease_expires_at = ${NOW('$3')} + make_interval(secs => $4)
      where id = $1 and fence = $2 and state = 'running' and lease_expires_at > ${NOW('$3')}
      returning lease_expires_at`,
    [input.jobId, input.fence, now, config.leaseSeconds],
  );
  return r.rows.length ? { ok: true, leaseExpiresAt: r.rows[0].lease_expires_at } : { ok: false, reason: 'not_current' };
}

/** Locks the job and checks the caller still holds it. */
async function holding(
  tx: Tx,
  input: HolderRef & { stage: WorkerStage },
): Promise<{ ok: true; flow: Flow; attempt: number } | { ok: false; reason: StaleReason }> {
  const j = await tx.query(
    `select state, fence, stage, flow, lease_expires_at > ${NOW('$2')} as live from public.jobs where id = $1 for update`,
    [input.jobId, input.now ?? null],
  );
  if (!j.rows.length) return { ok: false, reason: 'not_found' };
  const r = j.rows[0];
  if (r.state !== 'running' || int(r.fence) !== input.fence || !r.live) return { ok: false, reason: 'not_current' };
  if (r.stage !== input.stage) return { ok: false, reason: 'wrong_stage' };
  const a = await tx.query(`select attempt_no from public.job_attempts where job_id = $1 and fence = $2`, [input.jobId, input.fence]);
  return { ok: true, flow: r.flow, attempt: int(a.rows[0].attempt_no) };
}

async function endAttempt(tx: Tx, jobId: string, fence: number, outcome: string, now: Date | null, error?: string): Promise<void> {
  await tx.query(
    `update public.job_attempts set outcome = $3, ended_at = ${NOW('$4')}, error = $5 where job_id = $1 and fence = $2 and outcome is null`,
    [jobId, fence, outcome, now, error ?? null],
  );
}

class Rollback extends Error {
  constructor(readonly result: { ok: false; reason: 'reservation_released' }) {
    super('rollback');
  }
}

export interface FinishInput extends HolderRef {
  stage: WorkerStage;
  /** Where the stage's result was saved, e.g. jobs/<job>/<stage>/attempt-<n>/. Upload it first. */
  resultRef: string;
  /** What the finishing attempt's provider calls cost. */
  cost: StageCost;
}

export type FinishResult = { ok: true; job: Job } | { ok: false; reason: StaleReason | 'reservation_released' };

/**
 * REQ-TECH-47: one transaction records the result, settles the stage's reservation (screening's cost
 * goes to the cost log as ViralFarm's instead, REQ-PROD-53) and moves the job on: to
 * 'waiting_approval' after a manual job's timeline, to 'done' after the check, else 'queued' at the
 * next stage. A stale worker's finish is refused and changes nothing.
 */
export async function finishStage(db: Db, input: FinishInput, ledgerConfig: LedgerConfig = loadLedgerConfig()): Promise<FinishResult> {
  if (!input.resultRef) throw new JobsError('a finished stage needs the place its result was saved', 'invalid');
  const now = input.now ?? null;
  try {
    return await atomically(db, async (tx): Promise<FinishResult> => {
      const h = await holding(tx, input);
      if (!h.ok) return h;
      await tx.query(
        `update public.job_stages set result_ref = $3, finished_attempt = $4, finished_at = ${NOW('$5')}, actual_cost_micros = $6
          where job_id = $1 and stage = $2`,
        [input.jobId, input.stage, input.resultRef, h.attempt, now, input.cost.costMicros],
      );
      const costLog = { provider: input.cost.provider, unit: input.cost.unit, unitsUsed: input.cost.unitsUsed, attempt: h.attempt };
      if (isChargedStage(input.stage)) {
        const s = await settle(
          tx,
          { operationKey: stageOperationKey(input.jobId, input.stage), actualCostMicros: input.cost.costMicros, costLog },
          ledgerConfig,
        );
        // Released under a live lease: only the ledger's backstop does that, and it fails the job in
        // the same transaction, so this is not expected. Change nothing.
        if (s.outcome !== 'settled') throw new Rollback({ ok: false, reason: 'reservation_released' });
      } else {
        await logProviderCost(tx, { ...costLog, jobId: input.jobId, stage: input.stage, costMicros: input.cost.costMicros, borneBy: 'viralfarm' });
      }
      await endAttempt(tx, input.jobId, input.fence, 'finished', now);

      const next = nextStage(h.flow, input.stage);
      if (next === null) {
        await tx.query(
          `update public.jobs set state = 'done', stage = null, lease_holder = null, lease_expires_at = null where id = $1`,
          [input.jobId],
        );
        await endJob(tx, { jobId: input.jobId, endState: 'done' });
      } else {
        await tx.query(
          `update public.jobs set state = $2, stage = $3, lease_holder = null, lease_expires_at = null where id = $1`,
          [input.jobId, next === 'approval' ? 'waiting_approval' : 'queued', next],
        );
      }
      return { ok: true, job: await mustRead(tx, input.jobId) };
    });
  } catch (e) {
    if (e instanceof Rollback) return e.result;
    throw e;
  }
}

/** Ends a job as failed in the caller's transaction: REQ-TECH-25 via endJob, and an alert (REQ-TECH-48). */
async function failJob(tx: Tx, jobId: string, stage: string, why: string, now: Date | null): Promise<void> {
  const reason = `The ${stage} stage failed ${MAX_ATTEMPTS} times (${why}). Nothing from this job is charged to your budget.`;
  await tx.query(
    `update public.jobs set state = 'failed', end_reason = $2, lease_holder = null, lease_expires_at = null,
            blocked_at = null, blocked_shortfall_credits = null
      where id = $1`,
    [jobId, reason],
  );
  const released = await endJob(tx, { jobId, endState: 'failed' });
  await raiseAlert(tx, { kind: 'job_failed', jobId, detail: { stage, why, ...released, at: (now ?? new Date()).toISOString() } });
}

export interface FailInput extends HolderRef {
  stage: WorkerStage;
  /** What went wrong (kept on the attempt; internal). */
  error: string;
  /** The failed attempt's provider cost, if any: ViralFarm's, logged and never charged (REQ-TECH-23). */
  cost?: StageCost;
}

/**
 * REQ-TECH-48: the holder reports a failed attempt. The stage's reservation stays open for the next
 * attempt (REQ-TECH-23). If this was the third, the job fails: everything it recorded is released
 * (REQ-TECH-25) and an alert is written.
 */
export async function failAttempt(
  db: Db,
  input: FailInput,
  config: JobsConfig = loadJobsConfig(),
): Promise<{ ok: true; jobFailed: boolean; job: Job } | { ok: false; reason: StaleReason }> {
  const now = input.now ?? null;
  return atomically(db, async (tx) => {
    const h = await holding(tx, input);
    if (!h.ok) return h;
    await endAttempt(tx, input.jobId, input.fence, 'failed', now, input.error);
    if (input.cost) {
      await logProviderCost(tx, { ...input.cost, jobId: input.jobId, stage: input.stage, attempt: h.attempt, borneBy: 'viralfarm' });
    }
    const jobFailed = h.attempt >= config.maxAttempts;
    if (jobFailed) {
      await failJob(tx, input.jobId, input.stage, input.error, now);
    } else {
      await tx.query(`update public.jobs set state = 'queued', lease_holder = null, lease_expires_at = null where id = $1`, [input.jobId]);
    }
    return { ok: true as const, jobFailed, job: await mustRead(tx, input.jobId) };
  });
}

export interface RefusalInput extends HolderRef {
  stage: WorkerStage;
  /** The model's reason, shown to the creator. */
  reason: string;
  /** The refused call's provider cost, if any: ViralFarm's (REQ-PROD-52). */
  cost?: StageCost;
}

/**
 * REQ-TECH-51: a refusal is not retried. The job becomes 'refused' with the reason stored, and
 * everything it recorded against the cap is released (REQ-TECH-25), in one transaction. A refusal at
 * screening means the idea never reaches the timeline (REQ-PROD-53).
 */
export async function reportRefusal(
  db: Db,
  input: RefusalInput,
): Promise<{ ok: true; job: Job } | { ok: false; reason: StaleReason }> {
  if (!input.reason) throw new JobsError('a refusal needs its reason, for the creator', 'invalid');
  const now = input.now ?? null;
  return atomically(db, async (tx) => {
    const h = await holding(tx, input);
    if (!h.ok) return h;
    await endAttempt(tx, input.jobId, input.fence, 'refused', now, input.reason);
    if (input.cost) {
      await logProviderCost(tx, { ...input.cost, jobId: input.jobId, stage: input.stage, attempt: h.attempt, borneBy: 'viralfarm' });
    }
    await tx.query(
      `update public.jobs set state = 'refused', end_reason = $2, lease_holder = null, lease_expires_at = null where id = $1`,
      [input.jobId, input.reason],
    );
    await endJob(tx, { jobId: input.jobId, endState: 'refused' });
    return { ok: true as const, job: await mustRead(tx, input.jobId) };
  });
}

// ---------------------------------------------------------------------------------------------
// The creator's decision on the timeline (REQ-TECH-50, REQ-PROD-19, 20)
// ---------------------------------------------------------------------------------------------

export type DecisionResult = { ok: true; job: Job } | { ok: false; reason: 'not_found' | 'not_waiting_approval' };

async function lockWaiting(tx: Tx, jobId: string, creatorId?: string): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'not_waiting_approval' }> {
  const j = await tx.query(`select state, creator_id from public.jobs where id = $1 for update`, [jobId]);
  if (!j.rows.length || (creatorId !== undefined && j.rows[0].creator_id !== creatorId)) return { ok: false, reason: 'not_found' };
  if (j.rows[0].state !== 'waiting_approval') return { ok: false, reason: 'not_waiting_approval' };
  return { ok: true };
}

/**
 * Approves the (edited) timeline: the job is queued at scene_code. `approvedTimelineRef` is where the
 * control plane saved the edited timeline. Pass `creatorId` to refuse anyone else's job.
 */
export async function approveTimeline(
  db: Db,
  input: { jobId: string; approvedTimelineRef: string; creatorId?: string },
): Promise<DecisionResult> {
  if (!input.approvedTimelineRef) throw new JobsError('approval needs the saved, edited timeline', 'invalid');
  return atomically(db, async (tx) => {
    const w = await lockWaiting(tx, input.jobId, input.creatorId);
    if (!w.ok) return w;
    await tx.query(
      `update public.jobs set state = 'queued', stage = 'scene_code', approved_timeline_ref = $2 where id = $1`,
      [input.jobId, input.approvedTimelineRef],
    );
    return { ok: true as const, job: await mustRead(tx, input.jobId) };
  });
}

/** Discards the timeline: the job ends ('done', discardedAt set) with only the timeline's spend kept. */
export async function discardTimeline(db: Db, input: { jobId: string; creatorId?: string; now?: Date }): Promise<DecisionResult> {
  return atomically(db, async (tx) => {
    const w = await lockWaiting(tx, input.jobId, input.creatorId);
    if (!w.ok) return w;
    await tx.query(`update public.jobs set state = 'done', stage = null, discarded_at = ${NOW('$2')} where id = $1`, [
      input.jobId,
      input.now ?? null,
    ]);
    await endJob(tx, { jobId: input.jobId, endState: 'done' });
    return { ok: true as const, job: await mustRead(tx, input.jobId) };
  });
}

// ---------------------------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------------------------

/**
 * REQ-TECH-46, 48: every running job whose lease has run out loses it. The attempt ends
 * ('lease_expired'); if it was the stage's third, the job fails (REQ-TECH-25, an alert); otherwise it
 * is queued again at the same stage, its reservation still open (REQ-TECH-23). One transaction per job.
 * claimNextStage runs this first; a scheduler may run it too.
 */
export async function expireLeases(
  db: Db,
  input: { now?: Date } = {},
  config: JobsConfig = loadJobsConfig(),
): Promise<{ requeued: string[]; failed: string[] }> {
  const now = input.now ?? null;
  const due = await db.query(
    `select id from public.jobs where state = 'running' and lease_expires_at <= ${NOW('$1')} order by lease_expires_at`,
    [now],
  );
  const requeued: string[] = [];
  const failed: string[] = [];
  for (const { id } of due.rows) {
    await atomically(db, async (tx) => {
      const j = await tx.query(
        `select stage, fence from public.jobs where id = $1 and state = 'running' and lease_expires_at <= ${NOW('$2')}
          for update skip locked`,
        [id, now],
      );
      if (!j.rows.length) return;
      const { stage, fence } = j.rows[0];
      await endAttempt(tx, id, int(fence), 'lease_expired', now);
      const n = await tx.query(`select count(*)::int as n from public.job_attempts where job_id = $1 and stage = $2`, [id, stage]);
      if (n.rows[0].n >= config.maxAttempts) {
        await failJob(tx, id, stage, 'the worker stopped responding', now);
        failed.push(id);
      } else {
        await tx.query(`update public.jobs set state = 'queued', lease_holder = null, lease_expires_at = null where id = $1`, [id]);
        requeued.push(id);
      }
    });
  }
  return { requeued, failed };
}

/**
 * REQ-TECH-26 with the jobs table: the ledger's backstop (sweepStaleReservations), given the hook
 * that marks the stuck job failed in the same transaction. Retried on a deadlock (the ledger takes
 * its rows before the job's; every other path takes the job's first).
 */
export async function sweepStaleJobs(
  db: Db,
  input: { now?: Date } = {},
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<{ failedJobs: string[]; releasedOperations: string[] }> {
  const now = input.now ?? null;
  const onJobFailed = async (tx: Tx, jobId: string) => {
    const j = await tx.query(`select state, fence from public.jobs where id = $1 for update`, [jobId]);
    if (!j.rows.length || ['done', 'failed', 'refused'].includes(j.rows[0].state)) return;
    await tx.query(
      `update public.job_attempts set outcome = 'abandoned', ended_at = ${NOW('$2')} where job_id = $1 and outcome is null`,
      [jobId, now],
    );
    await tx.query(
      `update public.jobs set state = 'failed', lease_holder = null, lease_expires_at = null, blocked_at = null,
              blocked_shortfall_credits = null,
              end_reason = 'The job was stuck: one of its stages held budget for longer than allowed. Nothing from this job is charged to your budget.'
        where id = $1`,
      [jobId],
    );
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await sweepStaleReservations(db, { now: input.now, onJobFailed }, ledgerConfig);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (db instanceof pg.Pool && attempt < 5 && code && RETRYABLE.has(code)) continue;
      throw e;
    }
  }
}
