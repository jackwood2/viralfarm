// The credit balance as the model gateway's Charger (lib/gateway/types.ts; REQ-TECH-70, REQ-PROD-58, 62).
//
// Every model call is a row of credit_model_calls (supabase/migrations/20261204060000_credits.sql), written by
// openCall BEFORE the gateway forwards the request, so a crash between the provider's reply and the deduction leaves
// an open row the team can find (unsettledModelCalls) and settle. closeCall deducts the call's cost as a 'model'
// charge (key model_call:<call id>) and settles the row in the same transaction; a floor (confirmed: false) is
// deducted the same way and raised to the team. abandonCall settles the row with nothing deducted and raises it.
// "Raised to the team" is a row of the alerts table (kinds model_call_floor, model_call_abandoned), written in the
// same transaction as the settlement, the channel REQ-TECH-67's alerts already use.
import type { Charger, CloseCall, MeasuredCall } from '../gateway/types';
import { atomically as atomicallyAt, int, RC, type Db, type Tx } from './db';
import { readSetting, type Env } from './config';
import { CreditsError } from './errors';
import { canSpend, charge } from './credits';

/** The charger's writes run in their own READ COMMITTED transaction whatever the session default (F4). */
const atomically = <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> => atomicallyAt(db, fn, RC);

export type ModelCallOutcome = 'open' | 'charged' | 'charged_floor' | 'abandoned' | 'charged_by_hand';

export interface ModelCallRecord {
  callId: string;
  creatorId: string;
  projectId: string;
  runId: string;
  model: string;
  openedAt: Date;
  outcome: ModelCallOutcome;
  settledAt: Date | null;
  costUsdMicros: number | null;
  entryId: number | null;
  usage: unknown;
  providerRequestId: string | null;
  reason: string | null;
  /** charged_by_hand: who in the team settled it. */
  settledBy: string | null;
}

export interface CreditsChargerOptions {
  /** Where settings are read from (CREDIT_COVERS_USD_MICROS, CREDITS_PER_USD); process.env by default. */
  env?: Env;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !UUID.test(v)) throw new CreditsError(`${what} must be a uuid; got ${String(v).slice(0, 60)}`, 'invalid');
  return v;
};
const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || v === '' || v.length > max) throw new CreditsError(`${what} must be a non-empty string of at most ${max} characters`, 'invalid');
  return v;
};
const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.slice(0, n));

function toRecord(r: Record<string, unknown>): ModelCallRecord {
  return {
    callId: r.call_id as string,
    creatorId: r.creator_id as string,
    projectId: r.project_id as string,
    runId: r.run_id as string,
    model: r.model as string,
    openedAt: r.opened_at as Date,
    outcome: r.outcome as ModelCallOutcome,
    settledAt: (r.settled_at as Date | null) ?? null,
    costUsdMicros: r.cost_usd_micros == null ? null : int(r.cost_usd_micros),
    entryId: r.entry_id == null ? null : int(r.entry_id),
    usage: r.usage ?? null,
    providerRequestId: (r.provider_request_id as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    settledBy: (r.settled_by as string | null) ?? null,
  };
}

async function lockCall(tx: Tx, callId: string): Promise<ModelCallRecord> {
  const { rows } = await tx.query(`select * from credit_model_calls where call_id = $1 for update`, [callId]);
  if (!rows.length) throw new CreditsError(`no model call ${callId}`, 'not_found');
  return toRecord(rows[0]);
}

async function raise(tx: Tx, kind: 'model_call_floor' | 'model_call_abandoned', call: ModelCallRecord, detail: Record<string, unknown>): Promise<void> {
  await tx.query(`insert into alerts (kind, detail) values ($1, $2::jsonb)`, [
    kind,
    JSON.stringify({ callId: call.callId, creatorId: call.creatorId, projectId: call.projectId, runId: call.runId, model: call.model, ...detail }),
  ]);
}

/** lib/credits behind the gateway's Charger interface. `db` is a pool (each method runs in its own transaction). */
export class CreditsCharger implements Charger {
  constructor(
    private readonly db: Db,
    private readonly opts: CreditsChargerOptions = {},
  ) {}

  /** REQ-PROD-62: false when the balance is zero or below. */
  canSpend(creatorId: string): Promise<boolean> {
    return canSpend(this.db, creatorId);
  }

  /** Records the call as open, before the gateway forwards it (REQ-TECH-70). */
  async openCall(c: { callId: string; creatorId: string; projectId: string; runId: string; model: string }): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const creatorId = uuid(c.creatorId, 'creatorId');
    const projectId = uuid(c.projectId, 'projectId (every charge names its project, REQ-TECH-77)');
    const runId = text(c.runId, 'runId', 200);
    const model = text(c.model, 'model', 200);
    try {
      await this.db.query(`insert into credit_model_calls (call_id, creator_id, project_id, run_id, model) values ($1, $2, $3, $4, $5)`, [callId, creatorId, projectId, runId, model]);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23503') throw new CreditsError(`no creator ${creatorId}`, 'not_found');
      if (code === '23505') throw new CreditsError(`model call ${callId} is already recorded`, 'key_reused');
      throw err;
    }
  }

  /**
   * Deducts the call's cost and settles it, in one transaction. A floor (confirmed: false) is deducted the same way,
   * the row marked charged_floor with the reason, and raised. Idempotent: the same settlement again does nothing; a
   * different one for a settled call throws `already_settled`.
   */
  async closeCall(c: CloseCall): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const cost = c.costUsdMicros;
    if (!Number.isSafeInteger(cost) || cost < 0) throw new CreditsError(`costUsdMicros must be a whole number of at least 0; got ${String(cost)}`, 'invalid');
    const outcome: ModelCallOutcome = c.confirmed ? 'charged' : 'charged_floor';
    const reason = c.confirmed ? null : clip(c.unpricedReason || 'not priced exactly', 4000);
    await atomically(this.db, async (tx) => {
      const call = await lockCall(tx, callId);
      if (call.outcome !== 'open') {
        if (call.outcome === outcome && call.costUsdMicros === cost) return; // the same settlement, replayed
        throw new CreditsError(`model call ${callId} is already settled (${call.outcome})`, 'already_settled');
      }
      let entryId: number | null = null;
      if (cost > 0) {
        const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: 'model', providerCostUsdMicros: cost, idempotencyKey: `model_call:${callId}` }, { env: this.opts.env });
        entryId = w.entry.id;
      }
      await tx.query(
        `update credit_model_calls set outcome = $2, cost_usd_micros = $3, entry_id = $4, usage = $5::jsonb, provider_request_id = $6, reason = $7 where call_id = $1`,
        [callId, outcome, cost, entryId, JSON.stringify(c.usage), clip(c.providerRequestId, 200), reason],
      );
      if (!c.confirmed) await raise(tx, 'model_call_floor', call, { costUsdMicros: cost, entryId, reason, providerRequestId: clip(c.providerRequestId, 200) });
    });
  }

  /**
   * Settles the call as abandoned (nothing deducted) and raises it. `measured`, when given (a deduction that failed
   * every retry), is kept on the row: its cost and usage. A call already settled is left as it is.
   */
  async abandonCall(c: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const m = c.measured;
    const reason = clip(`${typeof c.reason === 'string' && c.reason ? c.reason : 'abandoned'}${m && !m.confirmed && m.unpricedReason ? `; not priced exactly: ${m.unpricedReason}` : ''}`, 4000);
    const cost = m && Number.isSafeInteger(m.costUsdMicros) && m.costUsdMicros >= 0 ? m.costUsdMicros : null;
    await atomically(this.db, async (tx) => {
      const call = await lockCall(tx, callId);
      if (call.outcome !== 'open') return; // settled already (a closeCall that did commit before its reply was lost)
      await tx.query(
        `update credit_model_calls set outcome = 'abandoned', cost_usd_micros = $2, usage = $3::jsonb, provider_request_id = $4, reason = $5 where call_id = $1`,
        [callId, cost, m ? JSON.stringify(m.usage) : null, clip(m?.providerRequestId ?? null, 200), reason],
      );
      await raise(tx, 'model_call_abandoned', call, { reason, measuredCostUsdMicros: cost, providerRequestId: clip(m?.providerRequestId ?? null, 200) });
    });
  }
}

/** One model call's record. */
export async function modelCall(db: Db, callId: string): Promise<ModelCallRecord | null> {
  const { rows } = await db.query(`select * from credit_model_calls where call_id = $1`, [uuid(callId, 'callId')]);
  return rows.length ? toRecord(rows[0]) : null;
}

/**
 * Calls recorded but never settled, oldest first: the gateway (or its host) stopped between forwarding a request and
 * settling its reply. For the team to find and settle by hand. `openedBefore` leaves out calls that may still be in
 * flight.
 */
export async function unsettledModelCalls(db: Db, opts: { openedBefore?: Date } = {}): Promise<ModelCallRecord[]> {
  const { rows } = await db.query(
    `select * from credit_model_calls where outcome = 'open' and ($1::timestamptz is null or opened_at < $1) order by opened_at, call_id`,
    [opts.openedBefore ?? null],
  );
  return rows.map(toRecord);
}

export interface OpenCallAlert {
  alertId: number;
  callId: string;
  creatorId: string;
  projectId: string;
  runId: string;
  model: string;
  openedAt: Date;
  ageSeconds: number;
}

/**
 * F5 of docs/verification/credits-gateway-2-2026-12-04.md (REQ-TECH-70: "raised to the team"). For the ops side to
 * call on a timer: raises one alert (kind model_call_open) for every model call still open longer than
 * OPEN_MODEL_CALL_ALERT_MINUTES (default 90: longer than the gateway's providerMaxMs and its close retries, so a call
 * still being read is never raised), with the creator, project, run, model and age, so the team can settle it
 * (settleModelCallByHand). Exactly once per call, however often or concurrently it runs: a unique index on the alert's
 * operation_key (model_call_open:<call id>). Returns the alerts written by this run. `now` defaults to the database's
 * clock.
 */
export async function raiseOpenModelCalls(db: Db, opts: { now?: Date; env?: Env } = {}): Promise<OpenCallAlert[]> {
  const minutes = readSetting('OPEN_MODEL_CALL_ALERT_MINUTES', opts.env ?? process.env);
  const { rows } = await db.query(
    `with t as (select coalesce($1::timestamptz, now()) as now)
     insert into alerts (kind, operation_key, detail)
     select 'model_call_open', 'model_call_open:' || c.call_id::text,
            jsonb_build_object('callId', c.call_id, 'creatorId', c.creator_id, 'projectId', c.project_id, 'runId', c.run_id,
                               'model', c.model, 'openedAt', c.opened_at,
                               'ageSeconds', floor(extract(epoch from (t.now - c.opened_at)))::bigint,
                               'reason', 'a model call is still open: the gateway stopped between forwarding it and settling its reply; settle it by hand (settleModelCallByHand) at the provider''s cost')
       from credit_model_calls c, t
      where c.outcome = 'open' and c.opened_at < t.now - make_interval(mins => $2)
      order by c.opened_at, c.call_id
     on conflict (operation_key) where kind = 'model_call_open' do nothing
     returning id, detail`,
    [opts.now ?? null, minutes],
  );
  return rows.map((r) => {
    const d = r.detail as Record<string, unknown>;
    return {
      alertId: int(r.id), callId: d.callId as string, creatorId: d.creatorId as string, projectId: d.projectId as string,
      runId: d.runId as string, model: d.model as string, openedAt: new Date(d.openedAt as string), ageSeconds: Number(d.ageSeconds),
    };
  });
}

/**
 * The team settles by hand a model call left open (a crash between the reply and the deduction): `costUsdMicros`
 * (the provider's cost, from its console or logs; 0 if it billed nothing) is deducted as the call's model charge (key
 * model_call:<call id>) and the call is settled charged_by_hand, recording who and why, in one transaction. A replay
 * with the same cost returns the record; a call already settled otherwise throws `already_settled`.
 */
export async function settleModelCallByHand(
  db: Db,
  input: { callId: string; costUsdMicros: number; settledBy: string; reason: string; providerRequestId?: string | null },
  opts: { env?: Env } = {},
): Promise<ModelCallRecord> {
  const callId = uuid(input.callId, 'callId');
  const cost = input.costUsdMicros;
  if (!Number.isSafeInteger(cost) || cost < 0) throw new CreditsError(`costUsdMicros must be a whole number of at least 0; got ${String(cost)}`, 'invalid');
  const settledBy = text(typeof input.settledBy === 'string' ? input.settledBy.trim() : input.settledBy, 'settledBy', 200);
  const reason = text(typeof input.reason === 'string' ? input.reason.trim() : input.reason, 'reason', 4000);
  return atomically(db, async (tx) => {
    const call = await lockCall(tx, callId);
    if (call.outcome !== 'open') {
      if (call.outcome === 'charged_by_hand' && call.costUsdMicros === cost) return call;
      throw new CreditsError(`model call ${callId} is already settled (${call.outcome})`, 'already_settled');
    }
    let entryId: number | null = null;
    if (cost > 0) {
      const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: 'model', providerCostUsdMicros: cost, idempotencyKey: `model_call:${callId}` }, { env: opts.env });
      entryId = w.entry.id;
    }
    const { rows } = await tx.query(
      `update credit_model_calls set outcome = 'charged_by_hand', cost_usd_micros = $2, entry_id = $3, settled_by = $4, reason = $5, provider_request_id = $6 where call_id = $1 returning *`,
      [callId, cost, entryId, settledBy, reason, clip(input.providerRequestId ?? null, 200)],
    );
    return toRecord(rows[0]);
  });
}
