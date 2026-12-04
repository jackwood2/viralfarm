// Provider calls in flight (proposed REQ-TECH-67): each paid call is recorded before it is sent and when its reply
// is read, so a worker that dies mid-stage leaves its calls on record and their cost reaches the cost log anyway.
// Tables: supabase/migrations/*_provider_calls.sql.
//
// How a caller uses it (lib/pipeline, around the agent gate and the voice call):
//   1. before sending: openProviderCall({ callId, jobId, stage, attempt, provider, unit, worstCaseMicros }). If it
//      says { ok: false } (the attempt no longer holds its claim) the call must not be sent.
//   2. after the reply is read (or the send failed, or was stopped): closeProviderCall({ callId, actualMicros, units,
//      providerRequestId, confirmed }). `confirmed: false` when the cost is not known (the gate recorded the call at
//      its worst case): it is then counted at its worst case and flagged.
//   3. the stage's own report (finishStage, failAttempt, reportRefusal) counts every call of its attempt not yet
//      counted, so nothing is counted twice; a dead attempt's calls are counted by expireLeases or the sweep, each on
//      a row of its own, an open one at its worst case, flagged unconfirmed, with one alert per attempt.
import { inTransaction, int, LedgerError, type Db, type Tx } from './db';
import { assertWhole } from './money';
import { insertCostLog, raiseAlert } from './costlog';
import { stageOperationKey } from './ledger';

export interface OpenProviderCallInput {
  /** The caller's id for this one call, unique across the system (the agent gate gives one per call; a UUID). */
  callId: string;
  /** For a call made by a job's stage: the job, the stage and the attempt (1 to 3) holding the claim. */
  jobId?: string;
  stage?: string;
  attempt?: number;
  /** For a call outside a job (for example the caption call): its operation key. Optional for a job's call. */
  operationKey?: string;
  /** Who is called, e.g. the LLM or TTS provider's name. */
  provider: string;
  /** What the units of the close count: tokens, characters, seconds. */
  unit: string;
  /** The most the call can cost, in millionths of a dollar (the gate's per-call worst case; TTS's for the script). */
  worstCaseMicros: number;
}

export type OpenProviderCallResult =
  /** Recorded (replay: the same call was already recorded with the same figures). Send the call. */
  | { ok: true; replay: boolean }
  /** The job's attempt is not open (its lease ran out, it was swept, it ended): do not send the call. */
  | { ok: false; reason: 'attempt_not_open' };

export interface CloseProviderCallInput {
  callId: string;
  /** What the call cost, in millionths of a dollar. Ignored (the worst case is used) when confirmed is false. */
  actualMicros: number;
  /** Units used (tokens of every kind, characters, seconds). 0 if unknown. */
  units: number;
  providerRequestId?: string | null;
  /**
   * false when the call's cost is not known: a reply whose usage could not be read, a send that failed, a call
   * stopped in flight. It is then counted at its worst case and flagged unconfirmed. Default true.
   */
  confirmed?: boolean;
}

export interface CloseProviderCallResult {
  /** false: the same close was already recorded (a repeat changes nothing). */
  recorded: boolean;
  /** The call was already counted by a cost-log row before this close (at its worst case, unconfirmed, when the
   * sweep got there first): the cost log keeps that figure. */
  alreadyCounted: boolean;
  /** The confirmed cost is above the worst case given when the call was opened (an alert was written). */
  overWorstCase: boolean;
}

/** Which calls: one attempt of a job's stage, an operation outside a job, or a list of call ids. */
export type CallSelector =
  | { jobId: string; stage: string; attempt: number }
  | { operationKey: string }
  | { callIds: string[] };

export interface TrackedCall {
  callId: string;
  jobId: string | null;
  stage: string | null;
  attempt: number | null;
  operationKey: string | null;
  provider: string;
  unit: string;
  worstCaseMicros: number;
  /** Null while the call is open. */
  closed: { actualMicros: number; units: number; confirmed: boolean } | null;
  /** What the call counts for: its actual cost if closed, else its worst case. */
  countedMicros: number;
  /** Open, or closed unconfirmed. */
  unconfirmed: boolean;
}

export interface TrackedCalls {
  calls: TrackedCall[];
  callIds: string[];
  /** The sum of countedMicros. */
  countedMicros: number;
  unconfirmedCalls: number;
  unconfirmedMicros: number;
}

const MAX_ID = 200;

function checkId(v: unknown, what: string): asserts v is string {
  if (typeof v !== 'string' || v === '' || v.length > MAX_ID) throw new LedgerError(`${what} must be text of 1 to ${MAX_ID} characters`, 'invalid');
}

/**
 * Records a paid call before it is sent. Returns { ok: false, reason: 'attempt_not_open' } when the job's attempt does
 * not hold its claim any more (the database checks it, and holds the attempt until this commits). The same callId
 * again with the same figures is a replay; with different figures it is refused (LedgerError 'key_reused').
 */
export async function openProviderCall(db: Db, input: OpenProviderCallInput): Promise<OpenProviderCallResult> {
  checkId(input.callId, 'callId');
  checkId(input.provider, 'provider');
  checkId(input.unit, 'unit');
  const forJob = input.jobId !== undefined || input.stage !== undefined || input.attempt !== undefined;
  if (forJob) {
    if (!input.jobId || !input.stage || !Number.isSafeInteger(input.attempt) || (input.attempt as number) < 1) {
      throw new LedgerError('a job\'s call names its job, stage and attempt (a whole number from 1)', 'invalid');
    }
  } else if (!input.operationKey) {
    throw new LedgerError('a call outside a job needs an operationKey', 'invalid');
  }
  if (input.operationKey !== undefined) checkId(input.operationKey, 'operationKey');
  assertWhole(input.worstCaseMicros, 'worstCaseMicros');
  if (input.worstCaseMicros < 1) throw new LedgerError('a paid call\'s worst case is at least 1 millionth of a dollar', 'invalid');
  try {
    return await inTransaction(db, async (tx) => {
      const ins = await tx.query(
        `insert into provider_calls (call_id, job_id, stage, attempt, operation_key, provider, unit, worst_case_micros)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (call_id) do nothing returning id`,
        [input.callId, input.jobId ?? null, input.stage ?? null, input.attempt ?? null, input.operationKey ?? null, input.provider, input.unit, input.worstCaseMicros],
      );
      if (ins.rows.length) return { ok: true as const, replay: false };
      const ex = await tx.query(
        `select job_id, stage, attempt, operation_key, provider, unit, worst_case_micros from provider_calls where call_id = $1`,
        [input.callId],
      );
      const r = ex.rows[0];
      const same = r && r.job_id === (input.jobId ?? null) && r.stage === (input.stage ?? null) && r.attempt === (input.attempt ?? null)
        && r.operation_key === (input.operationKey ?? null) && r.provider === input.provider && r.unit === input.unit
        && int(r.worst_case_micros) === input.worstCaseMicros;
      if (!same) throw new LedgerError(`provider call ${input.callId} is already recorded with other figures`, 'key_reused');
      return { ok: true as const, replay: true };
    });
  } catch (e) {
    const pe = e as { code?: string; detail?: string };
    if (pe.code === '23514' && pe.detail === 'attempt_not_open') return { ok: false, reason: 'attempt_not_open' };
    throw e;
  }
}

/**
 * Records a call's reply: its actual cost (or, unconfirmed, its worst case). Once per call: the same close again
 * changes nothing; a different one is refused (LedgerError 'key_reused'). A cost above the call's worst case is
 * recorded as it is and alerted (`provider_call_over_worst_case`). If the call was already counted (the sweep
 * counted it at its worst case after its worker's lease ran out), the cost log keeps that figure.
 */
export async function closeProviderCall(db: Db, input: CloseProviderCallInput): Promise<CloseProviderCallResult> {
  checkId(input.callId, 'callId');
  const confirmed = input.confirmed ?? true;
  if (confirmed) assertWhole(input.actualMicros, 'actualMicros');
  assertWhole(input.units, 'units');
  const requestId = input.providerRequestId ? String(input.providerRequestId).slice(0, MAX_ID) : null;
  return inTransaction(db, async (tx) => {
    const c = await tx.query(`select job_id, operation_key, worst_case_micros from provider_calls where call_id = $1`, [input.callId]);
    if (!c.rows.length) throw new LedgerError(`no provider call ${input.callId}`, 'not_found');
    const worst = int(c.rows[0].worst_case_micros);
    const ins = await tx.query(
      `insert into provider_call_closes (call_id, actual_micros, units_used, confirmed, provider_request_id)
       values ($1, $2, $3, $4, $5) on conflict (call_id) do nothing returning actual_micros`,
      [input.callId, confirmed ? input.actualMicros : worst, input.units, confirmed, requestId],
    );
    const covered = await tx.query(`select 1 from cost_log_calls where call_id = $1`, [input.callId]);
    const alreadyCounted = covered.rows.length > 0;
    if (!ins.rows.length) {
      const ex = await tx.query(`select actual_micros, units_used, confirmed from provider_call_closes where call_id = $1`, [input.callId]);
      const r = ex.rows[0];
      const same = r.confirmed === confirmed && int(r.units_used) === input.units && (!confirmed || int(r.actual_micros) === input.actualMicros);
      if (!same) throw new LedgerError(`provider call ${input.callId} is already closed with other figures`, 'key_reused');
      return { recorded: false, alreadyCounted, overWorstCase: confirmed && input.actualMicros > worst };
    }
    const overWorstCase = confirmed && input.actualMicros > worst;
    if (overWorstCase) {
      await raiseAlert(tx, {
        kind: 'provider_call_over_worst_case', jobId: c.rows[0].job_id ?? undefined, operationKey: c.rows[0].operation_key ?? undefined,
        detail: { callId: input.callId, worstCaseMicros: worst, actualMicros: input.actualMicros },
      });
    }
    return { recorded: true, alreadyCounted, overWorstCase };
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function toTracked(r: any): TrackedCall {
  const closed = r.actual_micros === null ? null : { actualMicros: int(r.actual_micros), units: int(r.units_used), confirmed: r.confirmed as boolean };
  const worst = int(r.worst_case_micros);
  return {
    callId: r.call_id, jobId: r.job_id, stage: r.stage, attempt: r.attempt, operationKey: r.operation_key, provider: r.provider, unit: r.unit,
    worstCaseMicros: worst, closed, countedMicros: closed ? closed.actualMicros : worst, unconfirmed: closed ? !closed.confirmed : true,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * The calls a selector names that no cost-log row counts yet, with what each counts for. Read in the caller's
 * transaction: lib/jobs calls it under the job's row lock, then writes the row that counts them (coversCalls).
 * A close committed between this read and that write is not lost: the link records the closed figure, and the
 * row's cost (taken from this read) is then the worst case, which is never less.
 */
export async function uncoveredCalls(db: Db, sel: CallSelector): Promise<TrackedCalls> {
  const [where, params] =
    'callIds' in sel ? [`p.call_id = any($1::text[])`, [sel.callIds]]
    : 'operationKey' in sel ? [`p.job_id is null and p.operation_key = $1`, [sel.operationKey]]
    : [`p.job_id = $1 and p.stage = $2 and p.attempt = $3`, [sel.jobId, sel.stage, sel.attempt]];
  const r = await db.query(
    `select p.call_id, p.job_id, p.stage, p.attempt, p.operation_key, p.provider, p.unit, p.worst_case_micros,
            c.actual_micros, c.units_used, c.confirmed
       from provider_calls p left join provider_call_closes c on c.call_id = p.call_id
      where ${where} and not exists (select 1 from cost_log_calls l where l.call_id = p.call_id)
      order by p.id`,
    params,
  );
  const calls = r.rows.map(toTracked);
  return {
    calls,
    callIds: calls.map((c) => c.callId),
    countedMicros: calls.reduce((s, c) => s + c.countedMicros, 0),
    unconfirmedCalls: calls.filter((c) => c.unconfirmed).length,
    unconfirmedMicros: calls.reduce((s, c) => s + (c.unconfirmed ? c.countedMicros : 0), 0),
  };
}

/**
 * Counts each uncounted call the selector names on a cost-log row of its own, as ViralFarm's (a dead or failed
 * attempt's calls are never charged, REQ-TECH-23): a closed call at its actual cost, an open one at its worst case,
 * flagged unconfirmed. With `alertKind`, one alert (for the whole selector) when any was unconfirmed. Pass a pool, or
 * a client inside the caller's transaction. Returns what was counted.
 */
export async function logCallsOnOwnRows(
  db: Db,
  sel: CallSelector,
  options: { alertKind?: string; reason?: string } = {},
): Promise<TrackedCalls> {
  return inTransaction(db, async (tx: Tx) => {
    const t = await uncoveredCalls(tx, sel);
    for (const c of t.calls) {
      await insertCostLog(tx, {
        jobId: c.jobId ?? undefined, stage: c.stage ?? undefined, attempt: c.attempt ?? undefined,
        operationKey: c.operationKey ?? (c.jobId && c.stage ? stageOperationKey(c.jobId, c.stage) : undefined),
        provider: c.provider, unit: c.unit, unitsUsed: c.closed?.units ?? 0, costMicros: c.countedMicros, borneBy: 'viralfarm',
        callId: `call:${c.callId}`, coversCalls: [c.callId],
      });
    }
    if (options.alertKind && t.unconfirmedCalls > 0) {
      const first = t.calls[0];
      await raiseAlert(tx, {
        kind: options.alertKind, jobId: first.jobId ?? undefined,
        operationKey: first.operationKey ?? (first.jobId && first.stage ? stageOperationKey(first.jobId, first.stage) : undefined),
        detail: {
          stage: first.stage, attempt: first.attempt, calls: t.calls.length, unconfirmedCalls: t.unconfirmedCalls,
          unconfirmedMicros: t.unconfirmedMicros, countedMicros: t.countedMicros, reason: options.reason ?? null,
        },
      });
    }
    return t;
  });
}
