// Jobs: create, claim a stage on a lease, renew, finish, fail, refuse, approve or discard, wait for
// budget, expire leases, sweep stuck jobs, read (REQ-TECH-45 to 51, 55; REQ-PROD-49, 50, 56;
// REQ-PROD-19, 20, 52, 53, 54). Tables: supabase/migrations/*_jobs.sql. Design:
// docs/research/job-queue-patterns.md, with the requirement rows winning where they differ.
//
// Rules this file keeps:
// - No transaction is open while a stage's work runs. A claim is one short transaction; the lease
//   (lease_expires_at), not a held lock, is what marks a job as taken.
// - Every write a worker makes carries the fence it claimed with, and is refused unless that fence
//   is the job's current one, the job is running, and the lease has not run out. A refused write
//   changes nothing about the job or the cap; the provider cost it reports is still logged as
//   ViralFarm's (REQ-TECH-47, 24).
// - Lock order, the ledger's (lib/ledger/ledger.ts): the job's row first, then (claims only) the
//   creator's row, then the ledger's rows. The ledger's backstop takes the job's row first too, in
//   the hook this file gives it.
// - What a creator reads about a failure is one of a fixed set of sentences (end_code); a worker's
//   name and raw error text stay in job_attempts and alerts, which only the server reads (REQ-TECH-45).
// - Time: every function takes an optional `now`, for tests. Production callers leave it out, so the
//   database's clock is used and the ledger is never handed a clock (it refuses one outside a test
//   database). Workers must never pass `now`.
import pg from 'pg';
import {
  inTransaction,
  LedgerError,
  int,
  periodOf,
  reserve,
  settle,
  endJob,
  logProviderCost,
  raiseAlert,
  sweepStaleReservations,
  uncoveredCalls,
  logCallsOnOwnRows,
  stageOperationKey,
  loadLedgerConfig,
  type Db,
  type Tx,
  type LedgerConfig,
  type CapKind,
  type SweepResult,
} from '../ledger';
import { loadJobsConfig, type JobsConfig } from './config';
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

/** Why a job failed, as the creator is told it. The database holds the same sentences. */
export type FailureCode = 'attempts_exhausted' | 'stuck' | 'internal';
export const FAILURE_REASONS: Record<FailureCode, string> = {
  attempts_exhausted: 'This video could not be made after three tries. Nothing from it is charged to your budget.',
  stuck: 'This video was stuck and has been stopped. Nothing from it is charged to your budget.',
  internal: 'This video could not be finished because of a problem on our side. Nothing from it is charged to your budget.',
};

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
  /** The worker holding the job (server-side only; the creator's row holds an opaque token). */
  leaseHolder: string | null;
  leaseExpiresAt: Date | null;
  fence: number;
  /** REQ-TECH-55: waiting for budget, with the shortfall in credits. */
  blocked: { shortfallCredits: number; at: Date } | null;
  /** 'refused', or why it failed (FAILURE_REASONS). */
  endCode: FailureCode | 'refused' | null;
  /** What the creator reads: the model's reason for a refusal, a fixed sentence for a failure. */
  endReason: string | null;
  /** Set if the creator discarded the timeline or a job waiting for budget (the job is then 'done'). */
  discardedAt: Date | null;
  approvedTimelineRef: string | null;
  /** Each finished stage's saved result. */
  results: Partial<Record<WorkerStage, StageResult>>;
  /**
   * For a revision (REQ-PROD-54): the revised job's saved results, which the revision starts from,
   * and the approved timeline (found up the chain of revisions).
   */
  revisionBase: {
    jobId: string;
    /** The revised job's saved results, with the timeline result of the first generation it descends from. */
    results: Partial<Record<WorkerStage, StageResult>>;
    /** The approved (edited) timeline of the first generation, if it was a manual one. */
    approvedTimelineRef: string | null;
    /** The timeline the video was generated from: the approved one (manual) or the timeline stage's result (autopilot). */
    timelineRef: string | null;
  } | null;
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
  /**
   * An unguessable token for this claim. Pass it with every write for this attempt: a write that
   * carries a token is refused unless it is this claim's. (The fence is a small counter anyone could
   * guess; the token is not.) Optional for now: a write without one is checked by fence alone.
   */
  token: string;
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

/** Why a worker's write was refused. Nothing about the job or the cap was changed. */
export type StaleReason = 'not_found' | 'not_current' | 'wrong_stage';

const JOB_COLUMNS = `j.id, j.creator_id, j.channel_id, j.project_id, j.kind, j.revision_of, j.flow, j.stage, j.state, j.fence,
  j.lease_expires_at, j.blocked_at, j.blocked_shortfall_credits, j.end_code, j.end_reason, j.discarded_at,
  j.approved_timeline_ref, j.created_at, j.updated_at,
  (select a.worker from public.job_attempts a where a.job_id = j.id and a.outcome is null) as holder,
  (select count(*) from public.job_attempts a where a.job_id = j.id and a.stage = j.stage)::int as attempts_at_stage`;

const NOW = (p: string) => `coalesce(${p}::timestamptz, now())`;
const ENDED: JobState[] = ['done', 'failed', 'refused'];

/* eslint-disable @typescript-eslint/no-explicit-any */
function toResults(stages: any[]): Partial<Record<WorkerStage, StageResult>> {
  const results: Partial<Record<WorkerStage, StageResult>> = {};
  for (const s of stages) {
    if (s.result_ref === null) continue;
    results[s.stage as WorkerStage] = {
      resultRef: s.result_ref, attempt: int(s.finished_attempt), finishedAt: s.finished_at, actualCostMicros: int(s.actual_cost_micros),
    };
  }
  return results;
}

function toJob(r: any, stages: any[], revisionBase: Job['revisionBase']): Job {
  return {
    id: r.id, creatorId: r.creator_id, channelId: r.channel_id, projectId: r.project_id, kind: r.kind, revisionOf: r.revision_of,
    flow: r.flow, capKind: r.flow, stage: r.stage, state: r.state, attemptsAtStage: int(r.attempts_at_stage),
    leaseHolder: r.state === 'running' ? r.holder : null, leaseExpiresAt: r.lease_expires_at, fence: int(r.fence),
    blocked: r.blocked_at === null ? null : { shortfallCredits: int(r.blocked_shortfall_credits), at: r.blocked_at },
    endCode: r.end_code, endReason: r.end_reason, discardedAt: r.discarded_at, approvedTimelineRef: r.approved_timeline_ref,
    results: toResults(stages), revisionBase, createdAt: r.created_at, updatedAt: r.updated_at,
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

const STAGE_COLUMNS = `stage, result_ref, finished_attempt, finished_at, actual_cost_micros`;

/** Reads one job, or null. Works with a pool or inside a transaction. */
export async function readJob(db: Db, jobId: string): Promise<Job | null> {
  const j = await db.query(`select ${JOB_COLUMNS} from public.jobs j where j.id = $1`, [jobId]);
  if (!j.rows.length) return null;
  const s = await db.query(`select ${STAGE_COLUMNS} from public.job_stages where job_id = $1`, [jobId]);
  let base: Job['revisionBase'] = null;
  if (j.rows[0].revision_of) {
    const prevId: string = j.rows[0].revision_of;
    const ps = await db.query(`select ${STAGE_COLUMNS} from public.job_stages where job_id = $1`, [prevId]);
    // A revision makes no timeline of its own: the timeline is the first generation's, at the root of
    // the chain of revisions (its approved, edited timeline in the manual flow; its timeline stage's
    // result in autopilot).
    const root = await db.query(
      `with recursive chain as (
         select id, revision_of, kind, approved_timeline_ref, 0 as depth from public.jobs where id = $1
         union all
         select p.id, p.revision_of, p.kind, p.approved_timeline_ref, c.depth + 1 from public.jobs p join chain c on p.id = c.revision_of
       )
       select id, approved_timeline_ref from chain where kind = 'first' order by depth limit 1`,
      [prevId],
    );
    const results = toResults(ps.rows);
    const rootRow = root.rows[0];
    if (rootRow && !results.timeline) {
      const rt = await db.query(`select ${STAGE_COLUMNS} from public.job_stages where job_id = $1 and stage = 'timeline'`, [rootRow.id]);
      const inherited = toResults(rt.rows).timeline;
      if (inherited) results.timeline = inherited;
    }
    const approvedTimelineRef: string | null = rootRow?.approved_timeline_ref ?? null;
    base = { jobId: prevId, results, approvedTimelineRef, timelineRef: approvedTimelineRef ?? results.timeline?.resultRef ?? null };
  }
  return toJob(j.rows[0], s.rows, base);
}

async function mustRead(db: Db, jobId: string): Promise<Job> {
  const job = await readJob(db, jobId);
  if (!job) throw new JobsError(`no job ${jobId}`, 'not_found');
  return job;
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

export type CreateJobInput = {
  channelId: string;
  projectId: string;
  /** Manual or autopilot: decides the cap it draws on and whether a first generation waits for approval. */
  flow: Flow;
  now?: Date;
} & (
  | { kind: 'first'; revisionOf?: undefined; /** If given, must own the channel. */ creatorId?: string }
  | { kind: 'revision'; revisionOf: string; /** The signed-in creator: must own the revised job. */ creatorId: string }
);

/**
 * A new job, queued at the screen stage. Never rejected for the concurrency limit (REQ-PROD-56).
 *
 * A revision (REQ-PROD-54) is a new job on the same project and channel as `revisionOf`, which must be
 * the creator's own and have ended `done` (not discarded). It starts from that job's saved results
 * (readJob's `revisionBase`, which carries the timeline the video was generated from): it screens the
 * revision text, then re-runs scene code, voice, render and check; no new timeline and no approval
 * wait. It keeps the flow of the video it revises, so it is charged to that flow's cap, and a manual
 * revision always starts from a timeline the creator approved. NOT checked here: that the creator has an active plan, which REQ-PROD-54 requires for a
 * revision (and REQ-PROD-35 for the autopilot flow). Plans are another task: the caller must check
 * before calling, and must decide the flow from the request, never from the client.
 */
export async function createJob(db: Db, input: CreateJobInput): Promise<Job> {
  if (input.flow !== 'manual' && input.flow !== 'autopilot') throw new JobsError(`unknown flow ${String(input.flow)}`, 'invalid');
  if (input.kind !== 'first' && input.kind !== 'revision') throw new JobsError(`unknown kind ${String((input as { kind: unknown }).kind)}`, 'invalid');
  if ((input.kind === 'revision') !== (input.revisionOf !== undefined)) {
    throw new JobsError('a revision names the job it revises, and only a revision does', 'invalid');
  }
  if (input.kind === 'revision' && !input.creatorId) throw new JobsError('a revision needs the creator asking for it', 'invalid');
  return atomically(db, async (tx) => {
    const ch = await tx.query(`select creator_id from public.channels where id = $1`, [input.channelId]);
    if (!ch.rows.length || (input.creatorId !== undefined && ch.rows[0].creator_id !== input.creatorId)) {
      throw new JobsError(`no channel ${input.channelId}`, 'not_found');
    }
    if (input.kind === 'revision') {
      const prev = await tx.query(
        `select project_id, channel_id, creator_id, state, discarded_at, flow from public.jobs where id = $1 for share`,
        [input.revisionOf],
      );
      const p = prev.rows[0];
      if (!p || p.creator_id !== input.creatorId) throw new JobsError(`no job ${input.revisionOf} to revise`, 'not_found');
      if (p.project_id !== input.projectId || p.channel_id !== input.channelId) {
        throw new JobsError('a revision is a new job on the same project and channel as the job it revises', 'invalid');
      }
      if (p.state !== 'done' || p.discarded_at !== null) {
        throw new JobsError('only a finished video can be revised', 'invalid');
      }
      // A revision keeps the flow of the job it revises (the database enforces it too): a manual
      // video's revision generates from the timeline the creator approved (REQ-PROD-19); an autopilot
      // video's stays on autopilot's cap and its no-approval exception (REQ-PROD-36).
      if (p.flow !== input.flow) throw new JobsError('a revision keeps the flow of the video it revises', 'invalid');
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
// Waiting for budget (REQ-TECH-55)
// ---------------------------------------------------------------------------------------------

/**
 * Re-evaluates every job waiting for budget against what its cap has left in the current period
 * (the credits it last asked for against cap - spent - reserved):
 * - it now fits: the mark is cleared and the next claim tries it;
 * - a new budget period has started: the shortfall is recomputed in the new period;
 * - the cap was raised, or budget freed by other jobs brings it closer: the lower shortfall is shown.
 * A job still short stays marked, so its shortfall is always shown and its creator can always end it.
 * Lowering the cap leaves the mark as it was. Rows another transaction holds are skipped (no waiting),
 * so this never deadlocks with a claim. Run by every claim and every lease sweep; callable on its own.
 * Returns the jobs whose mark was cleared or changed.
 */
export async function wakeWaitingJobs(db: Db, input: { now?: Date } = {}): Promise<string[]> {
  const r = await db.query(
    `with cur as (select ${periodOf('$1')} as p),
     w as (
       select j.id, j.blocked_shortfall_credits as old_short, j.blocked_cap_credits as bcap, j.blocked_period as bp,
              j.blocked_requested_credits as req, c.cap_credits as cap, cur.p,
              j.blocked_requested_credits
                - greatest(0, c.cap_credits - coalesce((select pp.spent_credits + pp.reserved_credits from public.cap_periods pp
                                                        where pp.cap_id = c.id and pp.period_start = cur.p), 0)) as new_short
         from public.jobs j
         join public.budget_caps c on c.channel_id = j.channel_id and c.kind = j.flow
         cross join cur
        where j.state = 'queued' and j.blocked_at is not null
        for update of j skip locked
     ),
     d as (select * from w where new_short <= 0 or p > bp or new_short < old_short or cap > bcap)
     update public.jobs j
        set blocked_at = case when d.new_short <= 0 then null else j.blocked_at end,
            blocked_shortfall_credits = case when d.new_short <= 0 then null
                                             when d.p > d.bp or d.cap > d.bcap then d.new_short
                                             else least(d.old_short, d.new_short) end,
            blocked_cap_credits = case when d.new_short <= 0 then null else greatest(d.bcap, d.cap) end,
            blocked_requested_credits = case when d.new_short <= 0 then null else j.blocked_requested_credits end,
            blocked_period = case when d.new_short <= 0 then null else greatest(d.bp, d.p) end
       from d
      where j.id = d.id
      returning j.id`,
    [input.now ?? null],
  );
  return r.rows.map((x) => x.id);
}

/** Clears the wait by hand (kept for callers and tests; wakeWaitingJobs and the re-check make it unnecessary). */
export async function unblockJobs(db: Db, input: { jobId?: string; channelId?: string }): Promise<number> {
  if (!input.jobId && !input.channelId) throw new JobsError('unblock a job or a channel', 'invalid');
  const r = await db.query(
    `update public.jobs set blocked_at = null, blocked_shortfall_credits = null, blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null
      where state = 'queued' and blocked_at is not null and ($1::uuid is null or id = $1) and ($2::uuid is null or channel_id = $2)`,
    [input.jobId ?? null, input.channelId ?? null],
  );
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Claim (REQ-TECH-46, 48, 49, 55; REQ-PROD-44's reservation before the stage runs)
// ---------------------------------------------------------------------------------------------

export interface ClaimInput {
  /** Who is claiming: kept on the attempt (server-side). */
  workerId: string;
  /** Tests only. */
  now?: Date;
  /** Only this job's next stage (a worker carrying on with one job). */
  onlyJobId?: string;
  /**
   * The stage's worst-case cost in millionths of a dollar (REQ-PROD-44, 48; REQ-TECH-53). Called inside the claim's
   * transaction for every stage, screening included (its worst case is kept as the bound on a late worker's cost,
   * REQ-TECH-47, though screening is never reserved), so it must be quick: computation from config, not a provider
   * call. A charged stage reserves it at its first attempt; the first claim's figure is kept on the stage record.
   */
  worstCaseMicros: (job: Job, stage: WorkerStage) => number | Promise<number>;
}

/**
 * Claims the oldest claimable stage and holds it on a lease. One short transaction:
 *   1. leases that have run out are expired and waiting jobs woken first (expireLeases);
 *   2. queued jobs, oldest first, whose creator has fewer than MAX_CONCURRENT_JOBS running; a job
 *      waiting for budget is a candidate again BUDGET_RECHECK_SECONDS after it was last refused;
 *   3. per candidate: its row (skipped if another claimer holds it), then its creator's row (waited
 *      for, so two claims for one creator decide one after the other and the limit holds);
 *   4. for a charged stage, its worst case is reserved on the job's cap (on a later attempt the
 *      reservation already open is reused, REQ-TECH-23). If refused for lack of budget, the job waits
 *      for budget (REQ-TECH-55): it stays queued, holds no lease, counts no attempt, and shows the
 *      shortfall. If the ledger says the stage's reservation exists but holds nothing (it was settled
 *      or released by something other than this code), the stage is not run: the job is failed with
 *      an alert, since its ledger record says it has already ended;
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
  // A queued job; one waiting for budget only once its re-check is due. $now and $recheck are the
  // positions of the clock and BUDGET_RECHECK_SECONDS in the query using it.
  const claimable = (nowP: string, recheckP: string) => `j.state = 'queued'
    and (j.blocked_at is null or j.blocked_at <= ${NOW(nowP)} - make_interval(secs => ${recheckP}))`;
  return atomically(db, async (tx) => {
    const cands = await tx.query(
      `select j.id from public.jobs j
        where ${claimable('$3', '$4')} and ($1::uuid is null or j.id = $1)
          and (select count(*) from public.jobs r where r.creator_id = j.creator_id and r.state = 'running') < $2
        order by j.created_at, j.seq
        limit 100`,
      [input.onlyJobId ?? null, max, now, config.budgetRecheckSeconds],
    );
    for (const { id } of cands.rows) {
      // Locks taken for a candidate that is not claimed are let go at once (rollback to savepoint),
      // so a claim never holds one creator's row while waiting for another's.
      await tx.query('savepoint claim_candidate');
      const outcome = await tryCandidate(tx, id, claimable, input, now, max, config, ledgerConfig);
      if (outcome.kind === 'claimed') {
        await tx.query('release savepoint claim_candidate');
        return outcome.claim;
      }
      await tx.query('rollback to savepoint claim_candidate');
      if (outcome.kind === 'blocked') {
        // The database checks the mark against the ledger (the stage really does not fit what the cap
        // has left). If budget was freed by another transaction since the reserve was refused, it
        // refuses the mark: the job is then left queued, unmarked, and the next claim tries it again.
        await tx.query('savepoint mark_waiting');
        try {
          // The refusal behind the mark, on record in the same transaction (the database refuses a mark without
          // one, phase-4 G1); it is checked against the ledger when written.
          await tx.query(
            `insert into public.job_budget_refusals (job_id, stage, requested_credits, period_start) values ($1, $2, $3, ${periodOf('$4')})`,
            [id, outcome.stage, outcome.requestedCredits, now],
          );
          await tx.query(
            `update public.jobs set blocked_at = ${NOW('$2')}, blocked_shortfall_credits = $3, blocked_cap_credits = $4,
                    blocked_requested_credits = $5, blocked_period = ${periodOf('$2')}
              where id = $1 and state = 'queued'`,
            [id, now, outcome.shortfallCredits, outcome.capCredits, outcome.requestedCredits],
          );
          await tx.query('release savepoint mark_waiting');
        } catch (e) {
          await tx.query('rollback to savepoint mark_waiting');
          if ((e as { code?: string }).code !== '23514') throw e;
        }
      } else if (outcome.kind === 'exhausted' || outcome.kind === 'not_held' || outcome.kind === 'no_worst_case') {
        // This job alone cannot be run: it fails (with an alert), and the claim goes on to the next
        // candidate. One job's fault never stops another's claim (REQ-TECH-49).
        const row = await tx.query(`select stage from public.jobs where id = $1 and state = 'queued' for update`, [id]);
        if (row.rows.length) {
          const code: FailureCode = outcome.kind === 'exhausted' ? 'attempts_exhausted' : 'internal';
          const detail =
            outcome.kind === 'exhausted' ? 'no attempts left'
            : outcome.kind === 'not_held' ? `stage reservation ${outcome.state}`
            : `the stage's worst case could not be computed: ${outcome.message}`;
          await failJob(tx, id, row.rows[0].stage, code, detail, now);
        }
      }
      await tx.query('release savepoint claim_candidate');
    }
    return null;
  });
}

type CandidateOutcome =
  | { kind: 'claimed'; claim: Claim }
  | { kind: 'skipped' }
  | { kind: 'blocked'; stage: WorkerStage; shortfallCredits: number; capCredits: number; requestedCredits: number }
  | { kind: 'no_worst_case'; message: string }
  | { kind: 'not_held'; state: string }
  | { kind: 'exhausted' };

async function tryCandidate(
  tx: Tx,
  jobId: string,
  claimable: (nowP: string, recheckP: string) => string,
  input: ClaimInput,
  now: Date | null,
  max: number,
  config: JobsConfig,
  ledgerConfig: LedgerConfig,
): Promise<CandidateOutcome> {
  const locked = await tx.query(
    `select j.id, j.creator_id, j.channel_id, j.flow, j.stage, j.fence from public.jobs j
      where j.id = $1 and ${claimable('$2', '$3')}
      for update skip locked`,
    [jobId, now, config.budgetRecheckSeconds],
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

  // Every stage's worst case, screening's included (phase-4 G3: it bounds a late worker's cost, REQ-TECH-47), is
  // the caller's figure for this one job, asked for at each claim. If it cannot be had, or is not a whole, positive
  // number of millionths (a stage that costs nothing is still reserved at least one credit), this job is failed,
  // never run free (nor unbounded) and never shown as short of budget. Only a charged stage reserves it.
  const job = await mustRead(tx, jobId);
  let micros: number;
  try {
    micros = await input.worstCaseMicros(job, stage);
  } catch (e) {
    return { kind: 'no_worst_case', message: e instanceof Error ? e.message : String(e) };
  }
  if (typeof micros !== 'number' || !Number.isSafeInteger(micros) || micros < 1) {
    return { kind: 'no_worst_case', message: `worstCaseMicros returned ${String(micros)}` };
  }
  const worstCase = micros;
  if (isChargedStage(stage)) {
    let r: Awaited<ReturnType<typeof reserve>>;
    try {
      r = await reserve(
        tx,
        // `at` only when a test passes a clock: the ledger refuses it on a database not marked for tests.
        { channelId: row.channel_id, capKind: row.flow as CapKind, worstCaseCostMicros: micros, jobId, stage, ...(now ? { at: now } : {}) },
        ledgerConfig,
      );
    } catch (e) {
      // The ledger refusing this job's input (LedgerError) is this job's fault; anything else (the
      // database) is everyone's, and is thrown.
      if (e instanceof LedgerError || e instanceof RangeError) return { kind: 'no_worst_case', message: e.message };
      throw e;
    }
    if (!r.granted) {
      const cap = await tx.query(`select cap_credits from public.budget_caps where channel_id = $1 and kind = $2`, [row.channel_id, row.flow]);
      return { kind: 'blocked', stage, shortfallCredits: r.shortfallCredits, capCredits: int(cap.rows[0].cap_credits), requestedCredits: r.requestedCredits };
    }
    // A stage runs only on budget actually held for it (the ledger's rule).
    if (!r.held) return { kind: 'not_held', state: r.reservation.state };
  }

  const fence = int(row.fence) + 1;
  const upd = await tx.query(
    `update public.jobs
        set state = 'running', fence = $2::bigint, lease_holder = 'lease-' || $2::bigint::text,
            lease_expires_at = ${NOW('$3')} + make_interval(secs => $4),
            blocked_at = null, blocked_shortfall_credits = null, blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null
      where id = $1
      returning lease_expires_at`,
    [jobId, fence, now, config.leaseSeconds],
  );
  // The stage record, made at the first claim, keeps the worst case that claim reserved (the bound on a
  // late worker's cost, REQ-TECH-47); a later attempt's record is the first one's.
  await tx.query(
    `insert into public.job_stages (job_id, stage, first_claimed_at, worst_case_micros) values ($1, $2, ${NOW('$3')}, $4) on conflict do nothing`,
    [jobId, stage, now, worstCase],
  );
  const att = await tx.query(
    `insert into public.job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, $2, $3, $4, $5, ${NOW('$6')})
     returning claim_token`,
    [jobId, stage, attempt, fence, input.workerId, now],
  );
  return {
    kind: 'claimed',
    claim: { jobId, stage, fence, attempt, workerId: input.workerId, token: att.rows[0].claim_token, leaseExpiresAt: upd.rows[0].lease_expires_at, job: await mustRead(tx, jobId) },
  };
}

// ---------------------------------------------------------------------------------------------
// The holder's writes: renew, finish, fail, refuse. Each is fenced.
// ---------------------------------------------------------------------------------------------

export interface HolderRef {
  jobId: string;
  fence: number;
  /** The claim's token (Claim.token). When given, the write is refused unless it matches. */
  token?: string;
  /** Tests only. */
  now?: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A token that cannot be a uuid can match nothing; it is passed on as null with `bad` set. */
const tokenParam = (token?: string) => (token === undefined ? { given: false, value: null } : { given: true, value: UUID.test(token) ? token : null });

/** REQ-TECH-46: extends the lease. Refused if the lease has already run out or was taken over. */
export async function renewLease(
  db: Db,
  input: HolderRef,
  config: JobsConfig = loadJobsConfig(),
): Promise<{ ok: true; leaseExpiresAt: Date } | { ok: false; reason: 'not_current' }> {
  const now = input.now ?? null;
  const tk = tokenParam(input.token);
  const r = await db.query(
    `update public.jobs j set lease_expires_at = ${NOW('$3')} + make_interval(secs => $4)
      where j.id = $1 and j.fence = $2 and j.state = 'running' and j.lease_expires_at > ${NOW('$3')}
        and (not $5::boolean or exists (select 1 from public.job_attempts a
                                         where a.job_id = j.id and a.fence = j.fence and a.claim_token = $6::uuid))
      returning lease_expires_at`,
    [input.jobId, input.fence, now, config.leaseSeconds, tk.given, tk.value],
  );
  return r.rows.length ? { ok: true, leaseExpiresAt: r.rows[0].lease_expires_at } : { ok: false, reason: 'not_current' };
}

/** Locks the job and checks the caller still holds it. */
async function holding(
  tx: Tx,
  input: HolderRef & { stage: WorkerStage },
): Promise<{ ok: true; flow: Flow; kind: JobKind; attempt: number } | { ok: false; reason: StaleReason }> {
  const j = await tx.query(
    `select state, fence, stage, flow, kind, lease_expires_at > ${NOW('$2')} as live from public.jobs where id = $1 for update`,
    [input.jobId, input.now ?? null],
  );
  if (!j.rows.length) return { ok: false, reason: 'not_found' };
  const r = j.rows[0];
  if (r.state !== 'running' || int(r.fence) !== input.fence || !r.live) return { ok: false, reason: 'not_current' };
  const a = await tx.query(`select attempt_no, claim_token from public.job_attempts where job_id = $1 and fence = $2`, [input.jobId, input.fence]);
  const tk = tokenParam(input.token);
  if (tk.given && a.rows[0].claim_token !== tk.value) return { ok: false, reason: 'not_current' };
  if (r.stage !== input.stage) return { ok: false, reason: 'wrong_stage' };
  return { ok: true, flow: r.flow, kind: r.kind, attempt: int(a.rows[0].attempt_no) };
}

/**
 * REQ-TECH-47, 24: a write refused as stale still logs the provider cost it reports, as ViralFarm's,
 * against the attempt its fence names. Only for a real late worker: the fence must name an attempt
 * of this job at the stage reported, which did not end by its own report (it is still open with its
 * lease run out, or ended by lease expiry or by the backstop), and the token, if given, must be that
 * attempt's. Logged once per attempt (the job's row lock, taken first by every holder write,
 * serialises concurrent duplicates). REQ-TECH-47 (amended): the amount logged is at no more than the
 * stage's worst-case cost, the figure its first claim reserved (job_stages.worst_case_micros); a larger
 * report is logged at that figure, with an alert carrying the reported one. A stage record from before
 * that column was kept has no figure: its reservation (whole credits) is the bound, and with neither (a screening
 * record from before phase-4 G3) the bound is 0: nothing is logged beyond the alert. Screening's worst case is kept
 * like every other stage's (G3).
 *
 * Provider calls (REQ-TECH-67, proposed): the attempt's calls recorded in flight and not yet counted are counted
 * first, each on its own row (an open one at its worst case, flagged), and the late row then holds only what the
 * bounded report adds above what the attempt's calls already count: nothing is counted twice.
 */
async function logLateCost(
  tx: Tx,
  input: HolderRef & { stage: WorkerStage; cost?: StageCost },
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<void> {
  if (!input.cost) return;
  const a = await tx.query(`select attempt_no, stage, outcome, claim_token from public.job_attempts where job_id = $1 and fence = $2`, [
    input.jobId,
    input.fence,
  ]);
  const at = a.rows[0];
  if (!at || at.stage !== input.stage || !(at.outcome === null || at.outcome === 'lease_expired' || at.outcome === 'abandoned')) return;
  const tk = tokenParam(input.token);
  if (tk.given && at.claim_token !== tk.value) return;
  const key = `${stageOperationKey(input.jobId, input.stage)}:attempt:${at.attempt_no}:late`;
  const dup = await tx.query(`select 1 from public.cost_log where operation_key = $1 limit 1`, [key]);
  if (dup.rows.length) return;
  let costMicros = input.cost.costMicros;
  const res = await tx.query(
    `select (select s.worst_case_micros from public.job_stages s where s.job_id = $2 and s.stage = $3) as worst,
            (select r.credits from public.reservations r where r.operation_key = $1) as credits`,
    [stageOperationKey(input.jobId, input.stage), input.jobId, input.stage],
  );
  const w = res.rows[0];
  const bound = w.worst !== null ? int(w.worst) : w.credits !== null ? int(w.credits) * ledgerConfig.creditUsdMicros : 0;
  if (costMicros > bound) {
    await raiseAlert(tx, {
      kind: 'late_cost_over_worst_case', jobId: input.jobId, operationKey: key,
      detail: { reportedCostMicros: input.cost.costMicros, loggedCostMicros: bound },
    });
    costMicros = bound;
  }
  const attempt = int(at.attempt_no);
  await logCallsOnOwnRows(tx, { jobId: input.jobId, stage: input.stage, attempt }, { alertKind: 'provider_calls_unconfirmed', reason: 'late_report' });
  costMicros = Math.max(0, costMicros - (await countedForAttempt(tx, input.jobId, input.stage, attempt)));
  await logProviderCost(tx, {
    ...input.cost, costMicros, jobId: input.jobId, stage: input.stage, attempt: int(at.attempt_no), operationKey: key, borneBy: 'viralfarm',
  });
}

/** What the cost log already counts for an attempt's provider calls (REQ-TECH-67, proposed). */
async function countedForAttempt(tx: Tx, jobId: string, stage: string, attempt: number): Promise<number> {
  const r = await tx.query(
    `select coalesce(sum(l.counted_micros), 0)::text as s from public.cost_log_calls l join public.provider_calls p on p.call_id = l.call_id
      where p.job_id = $1 and p.stage = $2 and p.attempt = $3`,
    [jobId, stage, attempt],
  );
  return int(r.rows[0].s);
}

/**
 * An attempt's own report (fail or refuse) with its calls (REQ-TECH-67, proposed): every call recorded in flight and
 * not yet counted is counted on a row of its own (as ViralFarm's; an open one at its worst case, flagged); the
 * reported cost, which includes them, is then logged only for what it adds above them. A report below what the
 * calls count is alerted (the calls' figures stand).
 */
async function logAttemptCost(
  tx: Tx,
  input: { jobId: string; stage: WorkerStage; attempt: number; cost?: StageCost },
): Promise<void> {
  const calls = await logCallsOnOwnRows(tx, { jobId: input.jobId, stage: input.stage, attempt: input.attempt });
  if (!input.cost) return;
  const rest = input.cost.costMicros - calls.countedMicros;
  if (rest < 0) {
    await raiseAlert(tx, {
      kind: 'reported_cost_below_calls', jobId: input.jobId, operationKey: stageOperationKey(input.jobId, input.stage),
      detail: { stage: input.stage, attempt: input.attempt, reportedCostMicros: input.cost.costMicros, callsCountedMicros: calls.countedMicros },
    });
  }
  if (rest > 0 || calls.calls.length === 0) {
    await logProviderCost(tx, {
      ...input.cost, costMicros: Math.max(0, rest), jobId: input.jobId, stage: input.stage, attempt: input.attempt, borneBy: 'viralfarm',
    });
  }
}

async function endAttempt(tx: Tx, jobId: string, fence: number, outcome: string, now: Date | null, error?: string): Promise<void> {
  await tx.query(
    `update public.job_attempts set outcome = $3, ended_at = ${NOW('$4')}, error = $5 where job_id = $1 and fence = $2 and outcome is null`,
    [jobId, fence, outcome, now, error ?? null],
  );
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
 * next stage. A stale worker's finish is refused and changes nothing about the job or the cap; its
 * cost is logged as ViralFarm's.
 *
 * If the ledger says the stage's reservation was released (only something other than this code can
 * do that to a running job), nothing is charged and the result is not kept: the ledger logs the cost
 * as ViralFarm's and writes an alert, and the job is failed (the 'internal' reason, a job_failed
 * alert), all committed together: the job is never left running on budget it no longer holds.
 */
export async function finishStage(db: Db, input: FinishInput, ledgerConfig: LedgerConfig = loadLedgerConfig()): Promise<FinishResult> {
  if (!input.resultRef) throw new JobsError('a finished stage needs the place its result was saved', 'invalid');
  const now = input.now ?? null;
  return atomically(db, async (tx): Promise<FinishResult> => {
    const h = await holding(tx, input);
    if (!h.ok) {
      await logLateCost(tx, input, ledgerConfig);
      return h;
    }
    // REQ-TECH-67 (proposed): the attempt's provider calls recorded in flight are counted by this stage's row, so
    // never twice. The stage's cost is at least what they count (an open one at its worst case).
    const calls = await uncoveredCalls(tx, { jobId: input.jobId, stage: input.stage, attempt: h.attempt });
    const costMicros = Math.max(input.cost.costMicros, calls.countedMicros);
    if (calls.countedMicros > input.cost.costMicros) {
      await raiseAlert(tx, {
        kind: 'reported_cost_below_calls', jobId: input.jobId, operationKey: stageOperationKey(input.jobId, input.stage),
        detail: { stage: input.stage, attempt: h.attempt, reportedCostMicros: input.cost.costMicros, callsCountedMicros: calls.countedMicros },
      });
    }
    const costLog = {
      provider: input.cost.provider, unit: input.cost.unit, unitsUsed: input.cost.unitsUsed, attempt: h.attempt,
      ...(calls.callIds.length ? { coversCalls: calls.callIds } : {}),
    };
    if (isChargedStage(input.stage)) {
      const s = await settle(
        tx,
        { operationKey: stageOperationKey(input.jobId, input.stage), actualCostMicros: costMicros, costLog },
        ledgerConfig,
      );
      if (s.outcome !== 'settled') {
        await endAttempt(tx, input.jobId, input.fence, 'failed', now, 'the stage reservation had been released; result not kept');
        await failJob(tx, input.jobId, input.stage, 'internal', 'stage reservation released under a live lease', now);
        return { ok: false, reason: 'reservation_released' };
      }
    } else {
      await logProviderCost(tx, { ...costLog, jobId: input.jobId, stage: input.stage, costMicros, borneBy: 'viralfarm' });
    }
    await tx.query(
      `update public.job_stages set result_ref = $3, finished_attempt = $4, finished_at = ${NOW('$5')}, actual_cost_micros = $6
        where job_id = $1 and stage = $2`,
      [input.jobId, input.stage, input.resultRef, h.attempt, now, costMicros],
    );
    await endAttempt(tx, input.jobId, input.fence, 'finished', now);

    const next = nextStage(h.flow, h.kind, input.stage);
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
}

/**
 * Ends a job as failed in the caller's transaction, the job's row already locked: the creator reads
 * a fixed sentence; the detail goes to the alert (server-side only). REQ-TECH-25 via endJob.
 */
async function failJob(tx: Tx, jobId: string, stage: string, code: FailureCode, detail: string, now: Date | null): Promise<void> {
  await tx.query(
    `update public.jobs set state = 'failed', end_code = $2, end_reason = $3, lease_holder = null, lease_expires_at = null,
            blocked_at = null, blocked_shortfall_credits = null, blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null
      where id = $1`,
    [jobId, code, FAILURE_REASONS[code]],
  );
  const released = await endJob(tx, { jobId, endState: 'failed' });
  await raiseAlert(tx, { kind: 'job_failed', jobId, detail: { stage, code, detail, ...released, at: (now ?? new Date()).toISOString() } });
}

export interface FailInput extends HolderRef {
  stage: WorkerStage;
  /** What went wrong. Kept on the attempt and in the alert, server-side only; never shown to the creator. */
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
    if (!h.ok) {
      await logLateCost(tx, input);
      return h;
    }
    await endAttempt(tx, input.jobId, input.fence, 'failed', now, input.error);
    await logAttemptCost(tx, { jobId: input.jobId, stage: input.stage, attempt: h.attempt, cost: input.cost });
    const jobFailed = h.attempt >= config.maxAttempts;
    if (jobFailed) {
      await failJob(tx, input.jobId, input.stage, 'attempts_exhausted', input.error, now);
    } else {
      await tx.query(`update public.jobs set state = 'queued', lease_holder = null, lease_expires_at = null where id = $1`, [input.jobId]);
    }
    return { ok: true as const, jobFailed, job: await mustRead(tx, input.jobId) };
  });
}

export interface RefusalInput extends HolderRef {
  stage: WorkerStage;
  /** The model's stated reason, shown to the creator (REQ-TECH-51). At most 2,000 characters are kept. */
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
  const reason = input.reason?.trim().slice(0, 2000);
  if (!reason) throw new JobsError('a refusal needs its reason, for the creator', 'invalid');
  const now = input.now ?? null;
  return atomically(db, async (tx) => {
    const h = await holding(tx, input);
    if (!h.ok) {
      await logLateCost(tx, input);
      return h;
    }
    await endAttempt(tx, input.jobId, input.fence, 'refused', now, reason);
    await logAttemptCost(tx, { jobId: input.jobId, stage: input.stage, attempt: h.attempt, cost: input.cost });
    await tx.query(
      `update public.jobs set state = 'refused', end_code = 'refused', end_reason = $2, lease_holder = null, lease_expires_at = null
        where id = $1`,
      [input.jobId, reason],
    );
    await endJob(tx, { jobId: input.jobId, endState: 'refused' });
    return { ok: true as const, job: await mustRead(tx, input.jobId) };
  });
}

// ---------------------------------------------------------------------------------------------
// The creator's decisions (REQ-TECH-50, 55; REQ-PROD-19, 20)
// ---------------------------------------------------------------------------------------------

export type DecisionResult =
  | { ok: true; job: Job }
  | { ok: false; reason: 'not_found' | 'not_waiting_approval' | 'not_waiting_for_budget' };

/** Locks the job; `not_found` unless it exists and belongs to `creatorId`. */
async function lockOwn(tx: Tx, jobId: string, creatorId: string | undefined) {
  if (!creatorId) return null;
  const j = await tx.query(`select state, creator_id, blocked_at from public.jobs where id = $1 for update`, [jobId]);
  if (!j.rows.length || j.rows[0].creator_id !== creatorId) return null;
  return j.rows[0] as { state: JobState; blocked_at: Date | null };
}

/**
 * Approves the (edited) timeline: the job is queued at scene_code, and the approval's time is kept (the
 * job history shows it, REQ-TECH-62). `approvedTimelineRef` is where the
 * control plane saved the edited timeline. `creatorId` is the signed-in creator (from the session,
 * never the request body): anyone else's job is `not_found`.
 */
export async function approveTimeline(
  db: Db,
  input: { jobId: string; approvedTimelineRef: string; creatorId: string; /** Tests only. */ now?: Date },
): Promise<DecisionResult> {
  if (!input.approvedTimelineRef) throw new JobsError('approval needs the saved, edited timeline', 'invalid');
  return atomically(db, async (tx): Promise<DecisionResult> => {
    const j = await lockOwn(tx, input.jobId, input.creatorId);
    if (!j) return { ok: false, reason: 'not_found' };
    if (j.state !== 'waiting_approval') return { ok: false, reason: 'not_waiting_approval' };
    await tx.query(
      `update public.jobs set state = 'queued', stage = 'scene_code', approved_timeline_ref = $2, approved_at = ${NOW('$3')} where id = $1`,
      [input.jobId, input.approvedTimelineRef, input.now ?? null],
    );
    return { ok: true, job: await mustRead(tx, input.jobId) };
  });
}

/**
 * Discards the timeline: the job ends ('done', discardedAt set) with only the timeline's spend kept.
 * `creatorId` as for approveTimeline.
 */
export async function discardTimeline(db: Db, input: { jobId: string; creatorId: string; now?: Date }): Promise<DecisionResult> {
  return atomically(db, async (tx): Promise<DecisionResult> => {
    const j = await lockOwn(tx, input.jobId, input.creatorId);
    if (!j) return { ok: false, reason: 'not_found' };
    if (j.state !== 'waiting_approval') return { ok: false, reason: 'not_waiting_approval' };
    await tx.query(`update public.jobs set state = 'done', stage = null, discarded_at = ${NOW('$2')} where id = $1`, [
      input.jobId,
      input.now ?? null,
    ]);
    await endJob(tx, { jobId: input.jobId, endState: 'done' });
    return { ok: true, job: await mustRead(tx, input.jobId) };
  });
}

/**
 * REQ-TECH-55: the creator ends a job waiting for budget. A discard of what remains: the job ends
 * 'done' with discardedAt set, everything already charged stays charged, any open reservation is
 * released. `creatorId` as for approveTimeline.
 */
export async function discardWaitingJob(db: Db, input: { jobId: string; creatorId: string; now?: Date }): Promise<DecisionResult> {
  return atomically(db, async (tx): Promise<DecisionResult> => {
    const j = await lockOwn(tx, input.jobId, input.creatorId);
    if (!j) return { ok: false, reason: 'not_found' };
    if (j.state !== 'queued' || j.blocked_at === null) return { ok: false, reason: 'not_waiting_for_budget' };
    await tx.query(
      `update public.jobs set state = 'done', stage = null, discarded_at = ${NOW('$2')},
              blocked_at = null, blocked_shortfall_credits = null, blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null
        where id = $1`,
      [input.jobId, input.now ?? null],
    );
    await endJob(tx, { jobId: input.jobId, endState: 'done' });
    return { ok: true, job: await mustRead(tx, input.jobId) };
  });
}

// ---------------------------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------------------------

/**
 * REQ-TECH-46, 48: every running job whose lease has run out loses it. The attempt ends
 * ('lease_expired'); if it was the stage's third, the job fails (REQ-TECH-25, an alert); otherwise it
 * is queued again at the same stage, its reservation still open (REQ-TECH-23). One transaction per job.
 * Also wakes jobs waiting for budget whose cap was raised or whose period has turned (REQ-TECH-55).
 * claimNextStage runs this first; a scheduler should run it too (about every LEASE_SECONDS / 2).
 */
export async function expireLeases(
  db: Db,
  input: { now?: Date } = {},
  config: JobsConfig = loadJobsConfig(),
): Promise<{ requeued: string[]; failed: string[]; woken: string[] }> {
  const now = input.now ?? null;
  const woken = await wakeWaitingJobs(db, { now: input.now });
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
      // REQ-TECH-67 (proposed): the dead attempt's provider calls reach the cost log now, each on its own row; one
      // still open is counted at its worst case, flagged unconfirmed, with one alert for the attempt.
      const a = await tx.query(`select attempt_no from public.job_attempts where job_id = $1 and fence = $2`, [id, int(fence)]);
      if (a.rows.length) {
        await logCallsOnOwnRows(tx, { jobId: id, stage, attempt: int(a.rows[0].attempt_no) }, { alertKind: 'provider_calls_unconfirmed', reason: 'lease_expired' });
      }
      const n = await tx.query(`select count(*)::int as n from public.job_attempts where job_id = $1 and stage = $2`, [id, stage]);
      if (n.rows[0].n >= config.maxAttempts) {
        await failJob(tx, id, stage, 'attempts_exhausted', 'the third lease ran out', now);
        failed.push(id);
      } else {
        await tx.query(`update public.jobs set state = 'queued', lease_holder = null, lease_expires_at = null where id = $1`, [id]);
        requeued.push(id);
      }
    });
  }
  return { requeued, failed, woken };
}

/**
 * REQ-TECH-26 with the jobs table: the ledger's backstop (sweepStaleReservations) with the hook that
 * decides, under the job's row lock and before the ledger touches the job, whether the job may be
 * failed: an ended job (done, discarded, failed, refused) is left alone and nothing of it refunded;
 * any other is moved to failed (the 'stuck' reason), its open attempt abandoned. If the stage settled
 * meanwhile, the ledger rolls the hook's writes back. The ledger's result is returned as it is.
 *
 * This, never the ledger's own sweepStaleReservations, is what a scheduler runs. Pass a pool.
 */
export async function sweepStaleJobs(
  db: Db,
  input: { now?: Date } = {},
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<SweepResult> {
  const now = input.now ?? null;
  const onJobFailed = async (tx: Tx, jobId: string): Promise<boolean> => {
    const j = await tx.query(`select state from public.jobs where id = $1 for update`, [jobId]);
    if (!j.rows.length || ENDED.includes(j.rows[0].state)) return false;
    const abandoned = await tx.query(
      `update public.job_attempts set outcome = 'abandoned', ended_at = ${NOW('$2')} where job_id = $1 and outcome is null
       returning stage, attempt_no`,
      [jobId, now],
    );
    for (const a of abandoned.rows) {
      await logCallsOnOwnRows(tx, { jobId, stage: a.stage, attempt: int(a.attempt_no) }, { alertKind: 'provider_calls_unconfirmed', reason: 'stuck' });
    }
    await tx.query(
      `update public.jobs set state = 'failed', end_code = 'stuck', end_reason = $2, lease_holder = null, lease_expires_at = null,
              blocked_at = null, blocked_shortfall_credits = null, blocked_cap_credits = null, blocked_requested_credits = null, blocked_period = null
        where id = $1`,
      [jobId, FAILURE_REASONS.stuck],
    );
    return true;
  };
  const result = await sweepStaleReservations(db, { ...(input.now ? { now: input.now } : {}), onJobFailed }, ledgerConfig);
  await releaseEndedJobsHolds(db, input, ledgerConfig);
  await sweepProviderCalls(db, input, ledgerConfig);
  return result;
}

/**
 * REQ-TECH-67 (proposed), the backstop for provider calls: every call recorded in flight is counted by the cost log
 * in the end. Counts, each on its own row as ViralFarm's (an open one at its worst case, flagged unconfirmed, with
 * one alert per attempt or operation):
 * - a job's calls not yet counted whose attempt has ended (whatever ended it: every lib/jobs route counts them as it
 *   ends the attempt, so these are calls written by some other route);
 * - calls outside a job not yet counted, opened longer ago than OPERATION_TIMEOUT.
 * Each attempt in its own transaction with the job's row locked first; one fault is alerted and does not stop the
 * rest. Run by sweepStaleJobs; callable on its own.
 */
export async function sweepProviderCalls(
  db: Db,
  input: { now?: Date } = {},
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<{ attempts: number; operations: number; errors: { key: string; message: string }[] }> {
  const errors: { key: string; message: string }[] = [];
  const dead = await db.query(
    `select distinct p.job_id, p.stage, p.attempt from public.provider_calls p
       join public.job_attempts a on a.job_id = p.job_id and a.stage = p.stage and a.attempt_no = p.attempt
      where a.outcome is not null and not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)`,
  );
  let attempts = 0;
  for (const r of dead.rows as { job_id: string; stage: string; attempt: number }[]) {
    try {
      await atomically(db, async (tx) => {
        await tx.query(`select 1 from public.jobs where id = $1 for update`, [r.job_id]);
        await logCallsOnOwnRows(tx, { jobId: r.job_id, stage: r.stage, attempt: r.attempt }, { alertKind: 'provider_calls_unconfirmed', reason: 'attempt_ended' });
      });
      attempts++;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.push({ key: `${r.job_id}:${r.stage}:${r.attempt}`, message });
      await raiseAlert(db, { kind: 'sweep_error', jobId: r.job_id, detail: { message } }).catch(() => {});
    }
  }
  const stray = await db.query(
    `select p.operation_key, array_agg(p.call_id order by p.id) as ids from public.provider_calls p
      where p.job_id is null and p.opened_at < ${NOW('$1')} - make_interval(secs => $2)
        and not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)
      group by p.operation_key`,
    [input.now ?? null, ledgerConfig.operationTimeoutSeconds],
  );
  let operations = 0;
  for (const r of stray.rows as { operation_key: string; ids: string[] }[]) {
    try {
      await logCallsOnOwnRows(db, { callIds: r.ids }, { alertKind: 'provider_calls_unconfirmed', reason: 'operation_timeout' });
      operations++;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.push({ key: r.operation_key, message });
      await raiseAlert(db, { kind: 'sweep_error', operationKey: r.operation_key, detail: { message } }).catch(() => {});
    }
  }
  return { attempts, operations, errors };
}

/**
 * REQ-TECH-26: an ended job holds nothing. Whatever route left an ended job (done, failed, refused)
 * with a reservation still open (a direct UPDATE, a restore, a hook that committed by itself), it is
 * released here, as the job's own end state says: a done job keeps every charge (open holds released,
 * nothing offset); a failed or refused job contributes zero (REQ-TECH-25: its spend is offset too).
 * Likewise a failed or refused job with a spend entry not yet offset (written after it ended, by direct
 * ledger calls: lib/jobs never does this) has it offset here, so it goes back to contributing zero
 * (REQ-TECH-25: "after it, the job contributes zero"). A done job's later spend is kept: a done job keeps
 * what it was charged.
 * A reservation naming a job that does not exist is released once it is older than
 * RESERVATION_MAX_AGE. Each job in its own transaction, the job's row locked first; one fault is
 * alerted and does not stop the rest. Run by sweepStaleJobs; callable on its own.
 */
export async function releaseEndedJobsHolds(
  db: Db,
  input: { now?: Date } = {},
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<{ released: string[]; errors: { jobId: string; message: string }[] }> {
  const found = await db.query(
    `select distinct r.job_id from public.reservations r left join public.jobs j on j.id = r.job_id
      where r.state = 'open' and r.job_id is not null
        and (j.state in ('done', 'failed', 'refused')
             or (j.id is null and r.opened_at < ${NOW('$1')} - make_interval(secs => $2)))
     union
     select s.job_id from public.ledger_entries s join public.jobs j on j.id = s.job_id
      where s.kind = 'spend' and j.state in ('failed', 'refused')
        and not exists (select 1 from public.ledger_entries o where o.kind = 'release' and o.offsets_entry_id = s.id)`,
    [input.now ?? null, ledgerConfig.reservationMaxAgeSeconds],
  );
  const released: string[] = [];
  const errors: { jobId: string; message: string }[] = [];
  for (const { job_id: jobId } of found.rows as { job_id: string }[]) {
    try {
      const done = await atomically(db, async (tx) => {
        const j = await tx.query(`select state from public.jobs where id = $1 for update`, [jobId]);
        const state: JobState | undefined = j.rows[0]?.state;
        if (state !== undefined && !ENDED.includes(state)) return false; // it is alive: not ours to touch
        const endState = state === 'failed' || state === 'refused' ? state : 'done';
        const r = await endJob(tx, { jobId, endState });
        if (r.releasedReservations === 0 && r.offsetEntries === 0) return false;
        await raiseAlert(tx, { kind: 'ended_job_held_budget', jobId, detail: { jobState: state ?? 'missing', ...r } });
        return true;
      });
      if (done) released.push(jobId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.push({ jobId, message });
      await raiseAlert(db, { kind: 'sweep_error', jobId, detail: { message } }).catch(() => {});
    }
  }
  return { released, errors };
}
