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
import { atomically, int, type Db, type Tx } from './db';
import type { Env } from './config';
import { CreditsError } from './errors';
import { canSpend, charge } from './credits';

export type ModelCallOutcome = 'open' | 'charged' | 'charged_floor' | 'abandoned';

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
