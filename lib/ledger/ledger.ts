// Reserve, settle, release, and ending a job (REQ-TECH-18 to 27, REQ-PROD-44, 45, 50 to 52).
// The tables are in supabase/migrations/*_budget_ledger.sql; the design in
// docs/research/ledger-patterns.md.
//
// Lock order, the same everywhere so two calls never deadlock:
//   1. the job's row (taken by the jobs layer: in its own transactions, and in the sweep's hook,
//      which runs before the ledger touches anything of that job);
//   2. the operation key's advisory lock (reserve);
//   3. reservations, in id order;
//   4. the period counters (cap_periods), in (period_start, cap_id) order: oldest month first.
// The cap record itself is read without a lock (see reserve).
//
// Every function takes a pool, or a client that is already inside the caller's transaction. A client
// outside any transaction is refused at the call with LedgerError('no_transaction'), so a sequence of
// statements is never run half-atomically (see inTransaction in db.ts).
import { loadLedgerConfig, type LedgerConfig } from './config';
import { inTransaction, int, periodOf, LedgerError, type Db, type Tx } from './db';
import { assertWhole, creditsFromMicros } from './money';
import { logProviderCost, raiseAlert, type CostLogInput } from './costlog';

export type CapKind = 'manual' | 'autopilot';
export type ReservationState = 'open' | 'settled' | 'released';
export type JobEndState = 'done' | 'failed' | 'refused';

export interface Reservation {
  id: number;
  operationKey: string;
  capId: string;
  creatorId: string;
  channelId: string;
  /** First day of the UTC month it counts in, 'YYYY-MM-DD' (REQ-TECH-27). */
  periodStart: string;
  jobId: string | null;
  stage: string | null;
  credits: number;
  state: ReservationState;
  openedAt: Date;
  closedAt: Date | null;
}

export interface LedgerEntry {
  id: number;
  capId: string;
  creatorId: string;
  channelId: string;
  jobId: string | null;
  stage: string | null;
  operationKey: string;
  kind: 'spend' | 'release';
  credits: number;
  providerCostMicros: number;
  periodStart: string;
  offsetsEntryId: number | null;
  reservationId: number | null;
  createdAt: Date;
}

const RESERVATION_COLUMNS = `id, operation_key, cap_id, creator_id, channel_id, period_start::text as period_start,
  job_id, stage, credits, state, opened_at, closed_at`;
const ENTRY_COLUMNS = `id, cap_id, creator_id, channel_id, job_id, stage, operation_key, kind, credits,
  provider_cost_micros, period_start::text as period_start, offsets_entry_id, reservation_id, created_at`;

/* eslint-disable @typescript-eslint/no-explicit-any */
function toReservation(r: any): Reservation {
  return {
    id: int(r.id), operationKey: r.operation_key, capId: r.cap_id, creatorId: r.creator_id, channelId: r.channel_id,
    periodStart: r.period_start, jobId: r.job_id, stage: r.stage, credits: int(r.credits), state: r.state,
    openedAt: r.opened_at, closedAt: r.closed_at,
  };
}

function toEntry(r: any): LedgerEntry {
  return {
    id: int(r.id), capId: r.cap_id, creatorId: r.creator_id, channelId: r.channel_id, jobId: r.job_id, stage: r.stage,
    operationKey: r.operation_key, kind: r.kind, credits: int(r.credits), providerCostMicros: int(r.provider_cost_micros),
    periodStart: r.period_start, offsetsEntryId: r.offsets_entry_id === null ? null : int(r.offsets_entry_id),
    reservationId: r.reservation_id === null ? null : int(r.reservation_id), createdAt: r.created_at,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** REQ-PROD-51, REQ-TECH-23: a stage's operation key is its job and stage, so every attempt shares it. */
export function stageOperationKey(jobId: string, stage: string): string {
  return `job:${jobId}:stage:${stage}`;
}

// ---------------------------------------------------------------------------------------------
// Reserve
// ---------------------------------------------------------------------------------------------

export interface ReserveInput {
  channelId: string;
  /** Which of the channel's two caps (REQ-TECH-15). The job's flow decides it. */
  capKind: CapKind;
  /** The operation's worst-case cost (REQ-PROD-44), converted to credits rounding up. */
  worstCaseCostMicros: number;
  /** Defaults to stageOperationKey(jobId, stage) for a stage; required for an operation outside a job. */
  operationKey?: string;
  jobId?: string;
  stage?: string;
  /**
   * The instant the reservation is opened, for tests only. Accepted only by a database carrying the
   * test-clock marker (see assertTestClock; the test helper creates it); anywhere else a call that
   * passes `at` is refused, so production reservations are always dated, and counted in the month
   * of, the database's own clock (REQ-TECH-27).
   */
  at?: Date;
}

export type ReserveResult =
  | {
      /** The key has a reservation: a new one, or (replay) the one it already had. */
      granted: true;
      reservation: Reservation;
      /** true when the key already had a reservation, in whatever state. */
      replay: boolean;
      /**
       * true only while the reservation is open: budget is held for this operation. A replay of a
       * settled or released reservation holds nothing, and its operation must not be run on it:
       * settled means it already ran and was charged (do not call the provider again); released
       * means it failed, was refused or was swept, and this key is finished (use a new key).
       */
      held: boolean;
    }
  | { granted: false; reason: 'insufficient_budget'; requestedCredits: number; remainingCredits: number; shortfallCredits: number };

/**
 * REQ-TECH-19: one atomic check-and-reserve. Either records an open reservation or refuses with the
 * shortfall. A refusal records nothing. With the same key again, returns the reservation already made
 * (REQ-TECH-22) in its real state, and `held` says whether it still holds budget: only an open one
 * does. A caller runs the paid operation only when `held` is true.
 */
export async function reserve(db: Db, input: ReserveInput, config: LedgerConfig = loadLedgerConfig()): Promise<ReserveResult> {
  if ((input.jobId === undefined) !== (input.stage === undefined)) {
    throw new LedgerError('jobId and stage go together: give both or neither', 'invalid');
  }
  const operationKey =
    input.operationKey ?? (input.jobId !== undefined ? stageOperationKey(input.jobId, input.stage as string) : undefined);
  if (!operationKey) throw new LedgerError('an operation outside a job needs an operationKey', 'invalid');
  const credits = creditsFromMicros(input.worstCaseCostMicros, config);
  if (credits <= 0) throw new LedgerError('a reservation must be for at least 1 credit', 'invalid');

  return inTransaction(db, async (tx) => {
    if (input.at !== undefined) await assertTestClock(tx, 'reserve({ at })');
    // Serialises calls with the same key, so two deliveries of one operation cannot both reserve,
    // and the second sees the first's outcome. Transaction-scoped, so a pooler cannot leak it.
    await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [operationKey]);

    const existing = await tx.query(`select ${RESERVATION_COLUMNS} from reservations where operation_key = $1`, [operationKey]);
    if (existing.rows.length) {
      const r = toReservation(existing.rows[0]);
      await assertSameOperation(tx, r, input);
      return { granted: true, reservation: r, replay: true, held: r.state === 'open' };
    }

    // Read without a lock. A cap change committed while this runs gives the same result as if it had
    // come just after this reservation: lowering is allowed below what is held (REQ-PROD-14), and a
    // raise not yet seen only refuses what a moment later would fit. (A FOR SHARE here was tried and
    // changed no outcome, so it is not taken.)
    const cap = await tx.query(
      `select id, creator_id, channel_id, cap_credits from budget_caps where channel_id = $1 and kind = $2`,
      [input.channelId, input.capKind],
    );
    if (!cap.rows.length) throw new LedgerError(`no ${input.capKind} cap for channel ${input.channelId}`, 'not_found');
    const { id: capId, creator_id: creatorId, cap_credits } = cap.rows[0];
    const capCredits = int(cap_credits);

    const p = await tx.query(`select ${periodOf('$1')}::text as period_start`, [input.at ?? null]);
    const periodStart: string = p.rows[0].period_start;
    await tx.query(`insert into cap_periods (cap_id, period_start) values ($1, $2) on conflict do nothing`, [capId, periodStart]);

    // The check and the reserve are one statement (ledger-patterns.md, 4b): under Read Committed a
    // second transaction waits for this row and re-checks the WHERE against the first's result.
    const upd = await tx.query(
      `update cap_periods set reserved_credits = reserved_credits + $3
        where cap_id = $1 and period_start = $2 and spent_credits + reserved_credits + $3 <= $4
        returning spent_credits`,
      [capId, periodStart, credits, capCredits],
    );
    if (!upd.rows.length) {
      const cur = await tx.query(`select spent_credits, reserved_credits from cap_periods where cap_id = $1 and period_start = $2`, [
        capId,
        periodStart,
      ]);
      const remainingCredits = Math.max(0, capCredits - int(cur.rows[0].spent_credits) - int(cur.rows[0].reserved_credits));
      return { granted: false, reason: 'insufficient_budget', requestedCredits: credits, remainingCredits, shortfallCredits: credits - remainingCredits };
    }

    const ins = await tx.query(
      `insert into reservations (operation_key, cap_id, creator_id, channel_id, period_start, job_id, stage, credits, opened_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()))
       returning ${RESERVATION_COLUMNS}`,
      [operationKey, capId, creatorId, input.channelId, periodStart, input.jobId ?? null, input.stage ?? null, credits, input.at ?? null],
    );
    return { granted: true, reservation: toReservation(ins.rows[0]), replay: false, held: true };
  });
}

/**
 * Refuses a caller-supplied instant unless the database carries the test-clock marker: a table
 * ledger_test_clock.enabled, in a schema the migrations never create, whose schema and table are both
 * owned by the database's owner. The test helper creates it; a database built from the migrations
 * does not have it, and no session setting, role or temporary object can stand in for it.
 *
 * Residual risk, stated plainly: the database's owner (or a superuser) can create that schema and
 * table on any database, production included, and so switch the test clock on. That is a deliberate
 * schema change by the most privileged role, not something application code or a session can do.
 */
async function assertTestClock(tx: Db, what: string): Promise<void> {
  const { rows } = await tx.query(
    `select exists (
       select 1 from pg_catalog.pg_namespace n
         join pg_catalog.pg_class c on c.relnamespace = n.oid
        where n.nspname = 'ledger_test_clock' and c.relname = 'enabled' and c.relkind = 'r'
          and n.nspowner = (select datdba from pg_catalog.pg_database where datname = current_database())
          and c.relowner = n.nspowner) as enabled`,
  );
  if (!rows[0].enabled) {
    throw new LedgerError(`${what}: a caller-supplied clock is for tests only; this database uses its own clock`, 'invalid');
  }
}

async function assertSameOperation(tx: Tx, r: Reservation, input: ReserveInput): Promise<void> {
  const cap = await tx.query(`select channel_id, kind from budget_caps where id = $1`, [r.capId]);
  const same =
    cap.rows[0].channel_id === input.channelId &&
    cap.rows[0].kind === input.capKind &&
    r.jobId === (input.jobId ?? null) &&
    r.stage === (input.stage ?? null);
  if (!same) {
    throw new LedgerError(`operation key ${r.operationKey} is already used by a different operation`, 'key_reused');
  }
}

// ---------------------------------------------------------------------------------------------
// Settle
// ---------------------------------------------------------------------------------------------

export interface SettleInput {
  operationKey: string;
  /** What the provider actually charged for the attempt that finished the operation. */
  actualCostMicros: number;
  /**
   * If given, the call's cost-log row (REQ-TECH-24) is written in the same transaction.
   * Its identity is `callId`, or `attempt:<n>` when only `attempt` is given. With an identity, a
   * settle on an already settled reservation tells a repeated report from a second real run: an
   * identity not yet in the cost log is a second run, and its cost is logged as ViralFarm's while the
   * ledger and the reservation stay exactly as they were; the same identity again writes nothing.
   * Without an identity a repeated settle is taken as the same report and writes nothing.
   * The row charged to the cap records how much was charged (up to the reservation) and how much was
   * ViralFarm's (the excess), REQ-TECH-24.
   */
  costLog?: Omit<CostLogInput, 'jobId' | 'stage' | 'operationKey' | 'costMicros' | 'borneBy' | 'chargedMicros'>;
}

export type SettleResult =
  | {
      outcome: 'settled';
      entry: LedgerEntry;
      /** Credits recorded against the cap: the actual, but never more than was reserved. */
      chargedCredits: number;
      /** Credits above the reservation, borne by ViralFarm (REQ-TECH-21). 0 on a replay. */
      excessCredits: number;
      replay: boolean;
      /** Whether this call wrote a cost-log row (on a replay: only for a second real run). */
      costLogged: boolean;
    }
  | { outcome: 'not_charged'; reason: 'reservation_released'; reservation: Reservation; costLogged: boolean };

/**
 * REQ-TECH-21: one spend entry for the actual cost, and the reservation marked settled, in one
 * transaction. Above the reservation, only the reserved amount is recorded and an alert raised.
 * Settling again with the same key changes nothing and returns the first outcome (REQ-TECH-22).
 * Settling a reservation already released (its job ended, or the backstop fired) charges nothing:
 * the cost is ViralFarm's, logged as such, and alerted.
 */
export async function settle(db: Db, input: SettleInput, config: LedgerConfig = loadLedgerConfig()): Promise<SettleResult> {
  const actualCredits = creditsFromMicros(input.actualCostMicros, config);
  return inTransaction(db, async (tx) => {
    const found = await tx.query(`select ${RESERVATION_COLUMNS} from reservations where operation_key = $1 for update`, [
      input.operationKey,
    ]);
    if (!found.rows.length) throw new LedgerError(`no reservation with operation key ${input.operationKey}`, 'not_found');
    const r = toReservation(found.rows[0]);
    const callId = input.costLog?.callId ?? (input.costLog?.attempt !== undefined ? `attempt:${input.costLog.attempt}` : undefined);
    const logIt = async (borneBy: 'cap' | 'viralfarm', chargedMicros?: number): Promise<boolean> =>
      input.costLog
        ? logProviderCost(tx, {
            ...input.costLog, callId, jobId: r.jobId ?? undefined, stage: r.stage ?? undefined,
            operationKey: r.operationKey, costMicros: input.actualCostMicros, borneBy, chargedMicros,
          })
        : false;

    if (r.state === 'settled') {
      const e = await tx.query(`select ${ENTRY_COLUMNS} from ledger_entries where kind = 'spend' and reservation_id = $1`, [r.id]);
      const entry = toEntry(e.rows[0]);
      // A second real run (a call identity not logged yet) is ViralFarm's cost; the ledger is untouched.
      const costLogged = callId !== undefined ? await logIt('viralfarm') : false;
      return { outcome: 'settled', entry, chargedCredits: entry.credits, excessCredits: 0, replay: true, costLogged };
    }
    if (r.state === 'released') {
      // REQ-TECH-22: the same report again changes nothing. With a call identity, "again" is that call
      // already logged (logIt writes nothing and says so); a new identity is a second real run, logged
      // and alerted once. Without one, any earlier settle of this released key was the same report.
      // The reservation row's lock (FOR UPDATE above) serialises concurrent settles of one key.
      let costLogged = false;
      if (callId !== undefined && input.costLog) {
        costLogged = await logIt('viralfarm');
        if (!costLogged) return { outcome: 'not_charged', reason: 'reservation_released', reservation: r, costLogged };
      } else {
        const earlier = await tx.query(`select 1 from alerts where kind = 'settle_after_release' and operation_key = $1 limit 1`, [r.operationKey]);
        if (earlier.rows.length) return { outcome: 'not_charged', reason: 'reservation_released', reservation: r, costLogged };
        costLogged = await logIt('viralfarm');
      }
      await raiseAlert(tx, {
        kind: 'settle_after_release', jobId: r.jobId ?? undefined, operationKey: r.operationKey,
        detail: { actualCostMicros: input.actualCostMicros, actualCredits },
      });
      return { outcome: 'not_charged', reason: 'reservation_released', reservation: r, costLogged };
    }

    const chargedCredits = Math.min(actualCredits, r.credits);
    const excessCredits = actualCredits - chargedCredits;
    const ins = await tx.query(
      `insert into ledger_entries (cap_id, creator_id, channel_id, job_id, stage, operation_key, kind, credits,
                                   provider_cost_micros, period_start, reservation_id)
       values ($1, $2, $3, $4, $5, $6, 'spend', $7, $8, $9, $10)
       returning ${ENTRY_COLUMNS}`,
      [r.capId, r.creatorId, r.channelId, r.jobId, r.stage, r.operationKey, chargedCredits, input.actualCostMicros, r.periodStart, r.id],
    );
    // The whole hold leaves the reserved total; what was charged joins the spent total. The period is
    // the reservation's, even if the month has turned since (REQ-TECH-27).
    await tx.query(
      `update cap_periods set reserved_credits = reserved_credits - $3, spent_credits = spent_credits + $4
        where cap_id = $1 and period_start = $2`,
      [r.capId, r.periodStart, r.credits, chargedCredits],
    );
    await tx.query(`update reservations set state = 'settled', closed_at = now() where id = $1`, [r.id]);
    // REQ-TECH-24, 21: charged up to the reservation; any excess is ViralFarm's, on the same row.
    const costLogged = await logIt('cap', Math.min(input.actualCostMicros, r.credits * config.creditUsdMicros));
    if (excessCredits > 0) {
      await raiseAlert(tx, {
        kind: 'actual_cost_over_reservation', jobId: r.jobId ?? undefined, operationKey: r.operationKey,
        detail: { reservedCredits: r.credits, actualCredits, excessCredits, actualCostMicros: input.actualCostMicros },
      });
    }
    return { outcome: 'settled', entry: toEntry(ins.rows[0]), chargedCredits, excessCredits, replay: false, costLogged };
  });
}

// ---------------------------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------------------------

/**
 * Releases one open reservation: nothing is recorded, the whole hold returns to the cap. For an
 * operation outside a job that failed or was refused (REQ-PROD-44). A stage's reservation is not
 * released when an attempt fails (REQ-TECH-23); it goes when the job ends (endJob).
 * Releasing again, or releasing one already settled, changes nothing (REQ-TECH-22).
 */
export async function release(db: Db, input: { operationKey: string }): Promise<{ reservation: Reservation; replay: boolean }> {
  return inTransaction(db, async (tx) => {
    const found = await tx.query(`select ${RESERVATION_COLUMNS} from reservations where operation_key = $1 for update`, [
      input.operationKey,
    ]);
    if (!found.rows.length) throw new LedgerError(`no reservation with operation key ${input.operationKey}`, 'not_found');
    const r = toReservation(found.rows[0]);
    if (r.state !== 'open') return { reservation: r, replay: true };
    const upd = await tx.query(
      `update reservations set state = 'released', closed_at = now() where id = $1 returning ${RESERVATION_COLUMNS}`,
      [r.id],
    );
    await tx.query(`update cap_periods set reserved_credits = reserved_credits - $3 where cap_id = $1 and period_start = $2`, [
      r.capId,
      r.periodStart,
      r.credits,
    ]);
    return { reservation: toReservation(upd.rows[0]), replay: false };
  });
}

// ---------------------------------------------------------------------------------------------
// Ending a job
// ---------------------------------------------------------------------------------------------

/**
 * Call in the same transaction that moves a job to an end state.
 * - Every end state releases the job's open reservations (REQ-TECH-26).
 * - 'failed' and 'refused' also write a release entry offsetting every spend entry of the job not yet
 *   offset, so the job contributes zero to the cap (REQ-TECH-25, REQ-PROD-50, 52). History stays.
 * Running it again changes nothing. Locks: the job's open reservations, then every period counter
 * it will change, oldest month first (the module's lock order), before changing any of them.
 */
export async function endJob(
  db: Db,
  input: { jobId: string; endState: JobEndState },
): Promise<{ releasedReservations: number; offsetEntries: number }> {
  return inTransaction(db, async (tx) => {
    const open = await tx.query(
      `select id, cap_id, period_start::text as period_start, credits from reservations
        where job_id = $1 and state = 'open' order by id for update`,
      [input.jobId],
    );
    const refund = input.endState === 'failed' || input.endState === 'refused';
    // Once the open reservations are locked no settle of this job can commit, so this list is final
    // (a settle that committed while we waited for the locks is in it: it is a new statement).
    const spends = refund
      ? await tx.query(
          `select s.cap_id, s.period_start::text as period_start from ledger_entries s
            where s.job_id = $1 and s.kind = 'spend'
              and not exists (select 1 from ledger_entries r where r.kind = 'release' and r.offsets_entry_id = s.id)`,
          [input.jobId],
        )
      : { rows: [] as { cap_id: string; period_start: string }[] };
    await lockCounters(tx, [...open.rows, ...spends.rows]);

    if (open.rows.length) {
      await tx.query(`update reservations set state = 'released', closed_at = now() where id = any($1::bigint[])`, [
        open.rows.map((r) => r.id),
      ]);
      await adjustCounters(tx, 'reserved_credits', open.rows, -1);
    }

    let offsetEntries = 0;
    if (refund) {
      const offsets = await tx.query(
        `insert into ledger_entries (cap_id, creator_id, channel_id, job_id, stage, operation_key, kind, credits,
                                     provider_cost_micros, period_start, offsets_entry_id)
         select s.cap_id, s.creator_id, s.channel_id, s.job_id, s.stage, s.operation_key || ':release:' || s.id, 'release',
                -s.credits, -s.provider_cost_micros, s.period_start, s.id
           from ledger_entries s
          where s.job_id = $1 and s.kind = 'spend'
            and not exists (select 1 from ledger_entries r where r.kind = 'release' and r.offsets_entry_id = s.id)
          order by s.id
         on conflict do nothing
         returning cap_id, period_start::text as period_start, credits`,
        [input.jobId],
      );
      // credits are already negative here
      await adjustCounters(tx, 'spent_credits', offsets.rows, 1);
      offsetEntries = offsets.rows.length;
    }
    return { releasedReservations: open.rows.length, offsetEntries };
  });
}

/** Locks the period counters named by rows, oldest month first, then by cap: the module's order. */
async function lockCounters(tx: Tx, rows: { cap_id: string; period_start: string }[]): Promise<void> {
  const keys = [...new Set(rows.map((r) => `${r.period_start}|${r.cap_id}`))].sort();
  for (const k of keys) {
    const [periodStart, capId] = k.split('|');
    await tx.query(`select 1 from cap_periods where period_start = $1 and cap_id = $2 for update`, [periodStart, capId]);
  }
}

/** Adds sign * credits to one counter column, grouped per cap and period, in the module's order. */
async function adjustCounters(
  tx: Tx,
  column: 'reserved_credits' | 'spent_credits',
  rows: { cap_id: string; period_start: string; credits: unknown }[],
  sign: 1 | -1,
): Promise<void> {
  const totals = new Map<string, number>();
  for (const r of rows) {
    const k = `${r.period_start}|${r.cap_id}`;
    totals.set(k, (totals.get(k) ?? 0) + sign * int(r.credits));
  }
  for (const k of [...totals.keys()].sort()) {
    const [periodStart, capId] = k.split('|');
    await tx.query(`update cap_periods set ${column} = ${column} + $3 where cap_id = $1 and period_start = $2`, [
      capId,
      periodStart,
      totals.get(k),
    ]);
  }
}

// ---------------------------------------------------------------------------------------------
// The backstop (REQ-TECH-26)
// ---------------------------------------------------------------------------------------------

export interface SweepOptions {
  /** The instant to judge ages from, for tests only (same rule as ReserveInput.at). */
  now?: Date;
  /**
   * The jobs layer's decision to fail a stuck job. Without it the sweep fails no job: it only reports
   * stale jobs as skipped ('no_hook'), because only the jobs layer knows whether a job may be failed.
   *
   * Called first, in the job's own transaction, before the ledger reads or writes anything of that
   * job. It should lock the job's row, check the job may be failed, and move it to `failed`. It
   * returns false to leave the job alone (for example it has ended); anything else means go on.
   * After it, the ledger re-checks under lock that the job still has a reservation open for longer
   * than RESERVATION_MAX_AGE; if not (its stage settled meanwhile), the whole transaction, the hook's
   * writes included, is rolled back and the job is reported skipped ('no_longer_stale'). If it
   * throws, that job's transaction is rolled back, an alert is written and the sweep goes on.
   */
  onJobFailed?: (tx: Tx, jobId: string) => Promise<boolean | void>;
}

export interface SweepResult {
  /** Jobs failed: hook confirmed, reservations released, spend offset, alert written. */
  failedJobs: string[];
  /** Stale jobs left alone, and why. */
  skippedJobs: { jobId: string; reason: 'no_longer_stale' | 'declined' | 'no_hook' }[];
  /** Jobs or operations whose handling threw; each also has a 'sweep_error' alert. */
  errors: { jobId?: string; operationKey?: string; message: string }[];
  /** Reservations outside a job released after OPERATION_TIMEOUT. */
  releasedOperations: string[];
}

class SkipJob extends Error {
  constructor(readonly reason: 'no_longer_stale' | 'declined') {
    super(reason);
  }
}

/**
 * Releases what has been open too long. A crashed worker alone releases nothing: its job is still
 * alive and resumes (REQ-PROD-49). Only age does.
 * - A job with a reservation open for longer than RESERVATION_MAX_AGE is failed, if onJobFailed
 *   confirms it: endJob(failed), an alert, all in one transaction per job. A job that has moved on
 *   since it was listed is left alone; the backstop never undoes a finished job.
 * - A reservation outside a job open for longer than OPERATION_TIMEOUT is released.
 * One job or operation that cannot be handled does not stop the others (REQ-TECH-26): its error is
 * recorded as an alert and returned, and the sweep carries on.
 */
export async function sweepStaleReservations(
  db: Db,
  options: SweepOptions = {},
  config: LedgerConfig = loadLedgerConfig(),
): Promise<SweepResult> {
  if (options.now !== undefined) await assertTestClock(db, 'sweepStaleReservations({ now })');
  const now = options.now ?? null;
  const result: SweepResult = { failedJobs: [], skippedJobs: [], errors: [], releasedOperations: [] };
  const staleJobSql = `select 1 from reservations
      where job_id = $1 and state = 'open'
        and opened_at < coalesce($2::timestamptz, now()) - ($3::bigint || ' seconds')::interval`;

  const staleJobs = await db.query(
    `select job_id from reservations
      where state = 'open' and job_id is not null
        and opened_at < coalesce($1::timestamptz, now()) - ($2::bigint || ' seconds')::interval
      group by job_id order by min(opened_at)`,
    [now, config.reservationMaxAgeSeconds],
  );

  for (const { job_id: jobId } of staleJobs.rows as { job_id: string }[]) {
    try {
      // A cheap look first, so a job that has moved on since the list is not even put to the hook.
      const still = await db.query(staleJobSql + ' limit 1', [jobId, now, config.reservationMaxAgeSeconds]);
      if (!still.rows.length) {
        result.skippedJobs.push({ jobId, reason: 'no_longer_stale' });
        continue;
      }
      if (!options.onJobFailed) {
        result.skippedJobs.push({ jobId, reason: 'no_hook' });
        continue;
      }
      const hook = options.onJobFailed;
      await inTransaction(db, async (tx) => {
        if ((await hook(tx, jobId)) === false) throw new SkipJob('declined');
        // The authority: under lock, after the hook holds the job's row.
        const locked = await tx.query(staleJobSql + ' order by id for update', [jobId, now, config.reservationMaxAgeSeconds]);
        if (!locked.rows.length) throw new SkipJob('no_longer_stale');
        const r = await endJob(tx, { jobId, endState: 'failed' });
        await raiseAlert(tx, {
          kind: 'reservation_max_age', jobId,
          detail: { reservationMaxAgeSeconds: config.reservationMaxAgeSeconds, ...r },
        });
      });
      result.failedJobs.push(jobId);
    } catch (e) {
      if (e instanceof SkipJob) {
        result.skippedJobs.push({ jobId, reason: e.reason });
        continue;
      }
      const message = e instanceof Error ? e.message : String(e);
      result.errors.push({ jobId, message });
      await raiseAlert(db, { kind: 'sweep_error', jobId, detail: { message } }).catch(() => {});
    }
  }

  const staleOps = await db.query(
    `select operation_key from reservations
      where state = 'open' and job_id is null
        and opened_at < coalesce($1::timestamptz, now()) - ($2::bigint || ' seconds')::interval
      order by opened_at`,
    [now, config.operationTimeoutSeconds],
  );
  for (const { operation_key: key } of staleOps.rows as { operation_key: string }[]) {
    try {
      const r = await release(db, { operationKey: key });
      if (!r.replay) result.releasedOperations.push(key);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      result.errors.push({ operationKey: key, message });
      await raiseAlert(db, { kind: 'sweep_error', operationKey: key, detail: { message } }).catch(() => {});
    }
  }
  return result;
}
