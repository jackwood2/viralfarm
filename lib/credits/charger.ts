// The credit balance as the model gateway's Charger (lib/gateway/types.ts; REQ-TECH-70, REQ-PROD-58, 62).
//
// Every model call is a row of credit_model_calls (supabase/migrations/20261204060000_credits.sql), written by
// openCall BEFORE the gateway forwards the request, so a crash between the provider's reply and the deduction leaves
// an open row the team can find (unsettledModelCalls) and settle. closeCall deducts the call's cost as a 'model'
// charge (key model_call:<call id>) and settles the row in the same transaction; a floor (confirmed: false) is
// deducted the same way and raised to the team. abandonCall settles the row with nothing deducted and raises it.
// "Raised to the team" is a row of the alerts table (kinds model_call_floor, model_call_abandoned), written in the
// same transaction as the settlement, the channel REQ-TECH-67's alerts already use.
//
// C3-1 of docs/verification/credits-gateway-3-2026-12-04.md: a call abandoned WITH its measured cost (the deduction
// failed every retry: the database unreachable for a few seconds) is a charge pending, not a loss. Its cost and usage
// are on the row; chargePendingModelCalls (scheduled by lib/ops' creditsTasks) deducts that cost once and settles the
// row charged_late, as does a late closeCall of the same settlement; settleModelCallByHand accepts an abandoned call.
// "Abandoned with nothing measured" (cost null) stays for the team to settle by hand.
//
// A run credential may carry a kind (lib/gateway issueRunCredential({ kind })): `screening` calls are charged as kind
// screening, everything else as model, in the same table, under the same key model_call:<call id>.
import type { CallKind, Charger, CloseCall, GatewayAlert, MeasuredCall, ReportedUsage, SeenUsage } from '../gateway/types';
import { priceReading } from '../gateway/usage';
import { loadPriceTable, type PriceEntry } from '../agent/prices';
import { atomically as atomicallyAt, int, RC, type Db, type Tx } from './db';
import { readSetting, settleMinutes, type Env } from './config';
import { CreditsError } from './errors';
import { canSpend, charge } from './credits';

/** The charger's writes run in their own READ COMMITTED transaction whatever the session default (F4). */
const atomically = <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> => atomicallyAt(db, fn, RC);

export type ModelCallOutcome = 'open' | 'charged' | 'charged_floor' | 'abandoned' | 'charged_late' | 'charged_by_hand';

export interface ModelCallRecord {
  callId: string;
  creatorId: string;
  projectId: string;
  runId: string;
  model: string;
  /** What the call is charged as (the run credential's kind; model by default). */
  kind: CallKind;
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
  /** The billing proxy (its heartbeat instance) that held the call; null when the gateway was given none. */
  proxyInstance: string | null;
  /** The usage the reply had reported so far while the call was open, and when it was last written. */
  seenUsage: SeenUsage | null;
  seenAt: Date | null;
  /** Settled (charged_late) from seenUsage, its proxy being gone (settleOpenModelCalls). */
  partial: boolean;
  /** The rest, charged once when the proxy came back with the reply's full figure (key model_call_rest:<call id>). */
  topupEntryId: number | null;
  topupCostUsdMicros: number | null;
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
    kind: ((r.kind as string | undefined) ?? 'model') as CallKind,
    openedAt: r.opened_at as Date,
    outcome: r.outcome as ModelCallOutcome,
    settledAt: (r.settled_at as Date | null) ?? null,
    costUsdMicros: r.cost_usd_micros == null ? null : int(r.cost_usd_micros),
    entryId: r.entry_id == null ? null : int(r.entry_id),
    usage: r.usage ?? null,
    providerRequestId: (r.provider_request_id as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    settledBy: (r.settled_by as string | null) ?? null,
    proxyInstance: (r.proxy_instance as string | null) ?? null,
    seenUsage: (r.seen_usage as SeenUsage | null) ?? null,
    seenAt: (r.seen_at as Date | null) ?? null,
    partial: r.partial === true,
    topupEntryId: r.topup_entry_id == null ? null : int(r.topup_entry_id),
    topupCostUsdMicros: r.topup_cost_usd_micros == null ? null : int(r.topup_cost_usd_micros),
  };
}

async function lockCall(tx: Tx, callId: string): Promise<ModelCallRecord> {
  const { rows } = await tx.query(`select * from credit_model_calls where call_id = $1 for update`, [callId]);
  if (!rows.length) throw new CreditsError(`no model call ${callId}`, 'not_found');
  return toRecord(rows[0]);
}

async function raise(tx: Tx, kind: 'model_call_floor' | 'model_call_abandoned' | 'model_call_rest_charged', call: ModelCallRecord, detail: Record<string, unknown>): Promise<void> {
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

  /** REQ-PROD-62: false when the balance (purchases past their expiry left out) is zero or below. */
  canSpend(creatorId: string): Promise<boolean> {
    return canSpend(this.db, creatorId, { env: this.opts.env });
  }

  /** Records the call as open, before the gateway forwards it (REQ-TECH-70). `kind`: model (default) or screening. */
  async openCall(c: { callId: string; creatorId: string; projectId: string; runId: string; model: string; kind?: CallKind; instance?: string }): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const creatorId = uuid(c.creatorId, 'creatorId');
    const projectId = uuid(c.projectId, 'projectId (every charge names its project, REQ-TECH-77)');
    const runId = text(c.runId, 'runId', 200);
    const model = text(c.model, 'model', 200);
    const kind = c.kind ?? 'model';
    if (kind !== 'model' && kind !== 'screening') throw new CreditsError(`kind must be model or screening; got ${String(kind)}`, 'invalid');
    const instance = c.instance === undefined ? null : text(c.instance, 'instance', 200);
    try {
      await this.db.query(`insert into credit_model_calls (call_id, creator_id, project_id, run_id, model, kind, proxy_instance) values ($1, $2, $3, $4, $5, $6, $7)`, [callId, creatorId, projectId, runId, model, kind, instance]);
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
  /**
   * Records on the OPEN call the usage its reply has reported so far (and the provider's request id): what
   * settleOpenModelCalls charges if the proxy dies before the reply ends. One statement, no lock held beyond it; a call
   * already settled, or a figure smaller than the one recorded (counts are cumulative), is left as it is.
   */
  async recordUsage(seen: { callId: string; providerRequestId: string | null; usage: SeenUsage }): Promise<void> {
    const callId = uuid(seen.callId, 'callId');
    const u = seenUsageOf(seen.usage);
    if (!u) throw new CreditsError('usage must hold whole-number token counts and a model', 'invalid');
    await this.db.query(
      `update credit_model_calls set seen_usage = $2::jsonb, provider_request_id = coalesce($3, provider_request_id)
        where call_id = $1 and outcome = 'open'
          and (seen_usage is null or coalesce((seen_usage->>'outputTokens')::bigint, 0) <= $4)`,
      [callId, JSON.stringify(u), clip(seen.providerRequestId, 200), u.outputTokens],
    );
  }

  async closeCall(c: CloseCall): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const cost = c.costUsdMicros;
    if (!Number.isSafeInteger(cost) || cost < 0) throw new CreditsError(`costUsdMicros must be a whole number of at least 0; got ${String(cost)}`, 'invalid');
    const outcome: ModelCallOutcome = c.confirmed ? 'charged' : 'charged_floor';
    const reason = c.confirmed ? null : clip(c.unpricedReason || 'not priced exactly', 4000);
    await atomically(this.db, async (tx) => {
      const call = await lockCall(tx, callId);
      // Settled from seen usage while this proxy was taken for dead (it was frozen, or a spill file is replayed): the
      // rest of the reply's figure is charged once, never the whole again.
      if (call.outcome === 'charged_late' && call.partial) { await takeRest(tx, call, cost, c.usage, this.opts.env); return; }
      if (call.outcome !== 'open') {
        if (call.outcome === outcome && call.costUsdMicros === cost) return; // the same settlement, replayed
        // C3-1: the gateway abandoned it with this measured cost (the deduction kept failing) and now settles it late,
        // from memory or its spill file: the pending charge is taken now, once.
        if ((call.outcome === 'abandoned' && call.entryId === null) || call.outcome === 'charged_late') {
          if (call.costUsdMicros === cost) { await takePending(tx, call, this.opts.env); return; }
        }
        throw new CreditsError(`model call ${callId} is already settled (${call.outcome})`, 'already_settled');
      }
      let entryId: number | null = null;
      if (cost > 0) {
        const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: call.kind, providerCostUsdMicros: cost, idempotencyKey: `model_call:${callId}` }, { env: this.opts.env });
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
  /**
   * Raises to the team something the gateway found that is not one call's settlement: an alerts row of the alert's kind
   * (gateway_spill_rejected: a spill line whose keyed checksum did not hold, so it was not settled). Only ids, the
   * claimed cost and the reason are kept, never a key or a credential.
   */
  async raise(alert: GatewayAlert): Promise<void> {
    if (alert?.kind !== 'gateway_spill_rejected') throw new CreditsError(`unknown gateway alert kind ${String(alert?.kind).slice(0, 60)}`, 'invalid');
    const detail: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(alert.detail ?? {})) {
      if (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) && (v === null || typeof v === 'number' || typeof v === 'string')) detail[k] = typeof v === 'string' ? v.slice(0, 300) : v;
    }
    await this.db.query(`insert into alerts (kind, detail) values ($1, $2::jsonb)`, [alert.kind, JSON.stringify(detail)]);
  }

  async abandonCall(c: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void> {
    const callId = uuid(c.callId, 'callId');
    const m = c.measured;
    const reason = clip(`${typeof c.reason === 'string' && c.reason ? c.reason : 'abandoned'}${m && !m.confirmed && m.unpricedReason ? `; not priced exactly: ${m.unpricedReason}` : ''}`, 4000);
    const cost = m && Number.isSafeInteger(m.costUsdMicros) && m.costUsdMicros >= 0 ? m.costUsdMicros : null;
    await atomically(this.db, async (tx) => {
      const call = await lockCall(tx, callId);
      // Settled from seen usage meanwhile: a measured figure is the reply's whole cost; the rest is charged once.
      if (call.outcome === 'charged_late' && call.partial && cost !== null && m) { await takeRest(tx, call, cost, m.usage, this.opts.env); return; }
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
export async function raiseOpenModelCalls(db: Db, opts: { now?: Date; env?: Env; staleSeconds?: number } = {}): Promise<OpenCallAlert[]> {
  const minutes = readSetting('OPEN_MODEL_CALL_ALERT_MINUTES', opts.env ?? process.env);
  // With staleSeconds (the scheduler's task): a call that settleOpenModelCalls will settle (usage seen, its proxy gone)
  // is not raised as open; it gets its own one alert when it is settled.
  const stale = opts.staleSeconds ?? null;
  const { rows } = await db.query(
    `with t as (select coalesce($1::timestamptz, now()) as now)
     insert into alerts (kind, operation_key, detail)
     select 'model_call_open', 'model_call_open:' || c.call_id::text,
            jsonb_build_object('callId', c.call_id, 'creatorId', c.creator_id, 'projectId', c.project_id, 'runId', c.run_id,
                               'model', c.model, 'openedAt', c.opened_at, 'proxyInstance', c.proxy_instance,
                               'usageSeen', c.seen_usage is not null,
                               'ageSeconds', floor(extract(epoch from (t.now - c.opened_at)))::bigint,
                               'reason', case when c.seen_usage is null
                                 then 'a model call is still open and no usage of its reply ever reached the billing proxy (it stopped before the provider''s first event, or the provider never answered): NOTHING has been charged for it. The provider may have billed it (it charges a request whose client disconnected while it was on track to succeed); settle it by hand (settleModelCallByHand) at the provider''s cost, or at 0 if it billed nothing'
                                 else 'a model call is still open: the gateway stopped between forwarding it and settling its reply; settle it by hand (settleModelCallByHand) at the provider''s cost' end)
       from credit_model_calls c, t
      where c.outcome = 'open' and c.opened_at < t.now - make_interval(mins => $2)
        and not ($3::int is not null and c.seen_usage is not null and c.proxy_instance is not null
                 and ${PROXY_GONE('c', '$3')})
      order by c.opened_at, c.call_id
     on conflict (operation_key) where kind = 'model_call_open' do nothing
     returning id, detail`,
    [opts.now ?? null, minutes, stale],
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
 * SQL: the billing proxy named by `<alias>.proxy_instance` is gone: no heartbeat of it that is not stopped and younger
 * than the stale period, by the DATABASE's clock (the clock the beats are written with; a caller's `now` moves only the
 * calls' age).
 */
const PROXY_GONE = (alias: string, staleSeconds: string) =>
  `not exists (select 1 from public.program_heartbeats h where h.instance = ${alias}.proxy_instance and h.stopped_at is null
                 and h.beat_at >= now() - make_interval(secs => ${staleSeconds}::int))`;

/** The usage the gateway recorded, as a well-formed SeenUsage, or null. Only our gateway writes it; read defensively. */
function seenUsageOf(v: unknown): SeenUsage | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const n = (k: string) => (typeof o[k] === 'number' && Number.isSafeInteger(o[k]) && (o[k] as number) >= 0 ? (o[k] as number) : null);
  const counts = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheWrite5mInputTokens', 'cacheWrite1hInputTokens'].map(n);
  if (typeof o.model !== 'string' || o.model.length > 200 || counts.some((x) => x === null)) return null;
  const u: SeenUsage = {
    model: o.model, inputTokens: counts[0]!, outputTokens: counts[1]!, cacheReadInputTokens: counts[2]!,
    cacheWrite5mInputTokens: counts[3]!, cacheWrite1hInputTokens: counts[4]!,
  };
  const ws = n('webSearchRequests');
  if (ws) u.webSearchRequests = ws;
  if (o.inferenceGeo === 'us') u.inferenceGeo = 'us';
  if (o.speed === 'fast') u.speed = 'fast';
  if (typeof o.unpricedReason === 'string' && o.unpricedReason) u.unpricedReason = o.unpricedReason.slice(0, 500);
  return u;
}

/**
 * A call settled from seen usage (charged_late, partial) and the reply's full figure arrives after all (its proxy was
 * frozen, not dead; or a spill file is replayed): the rest, `cost` less what was charged, is charged once as its own
 * entry (key model_call_rest:<call id>), recorded on the call with the full usage, and raised. Nothing when the rest is
 * zero or less (never charged back here: a refund is the team's) or when it was taken already. Under the row lock.
 */
async function takeRest(tx: Tx, call: ModelCallRecord, cost: number, usage: ReportedUsage, env: Env | undefined): Promise<void> {
  const charged = call.costUsdMicros ?? 0;
  if (call.topupEntryId !== null || cost <= charged) return;
  const rest = cost - charged;
  const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: call.kind, providerCostUsdMicros: rest, idempotencyKey: `model_call_rest:${call.callId}` }, { env });
  await tx.query(
    `update credit_model_calls set topup_entry_id = $2, topup_cost_usd_micros = $3, usage = $4::jsonb,
            reason = left(reason || '; the billing proxy came back with the reply''s full figure: the rest charged', 4000)
      where call_id = $1`,
    [call.callId, w.entry.id, rest, JSON.stringify(usage)],
  );
  await raise(tx, 'model_call_rest_charged', call, { chargedFromSeenUsdMicros: charged, fullCostUsdMicros: cost, restUsdMicros: rest, restEntryId: w.entry.id });
}

export interface SettledFromSeen {
  callId: string;
  creatorId: string;
  projectId: string;
  costUsdMicros: number;
  entryId: number | null;
  usage: SeenUsage;
}

/**
 * REQ-PROD-58, decision 72 (ViralFarm absorbs no provider cost): settles every model call left OPEN by a billing proxy
 * that is gone. A call qualifies when it has been open longer than OPEN_MODEL_CALL_SETTLE_MINUTES (default: the value of
 * OPEN_MODEL_CALL_ALERT_MINUTES), it names its proxy (proxy_instance), that proxy has no heartbeat younger than
 * `staleSeconds` that is not marked stopped (lib/ops' program_heartbeats; no row at all counts as gone), and the proxy
 * recorded the usage the reply had reported (seen_usage). Each is charged, at the price table, for exactly that usage,
 * as the call's own charge (key model_call:<call id>), settled charged_late with `partial`, and raised ONCE
 * (model_call_settled_partial: what was charged, and that the true figure may be higher: the output written after the
 * last record is not counted). Each call in its own transaction under its row lock, the conditions checked again
 * there: two sweeps at once, a late closeCall (the rest is charged, once), or settleModelCallByHand run as well (the
 * first wins; the other changes nothing or is refused) never charge twice.
 *
 * A call with NO usage seen (its proxy died before the provider's `message_start` reached it) is not settled here:
 * nothing can be known of what was billed; raiseOpenModelCalls raises it for a person. A recorded usage that cannot be
 * priced is raised the same way (model_call_open). The caller must judge only once it has reached the database for
 * `staleSeconds` in a row (after an outage every heartbeat is old): lib/ops' raise_open_model_calls task does.
 */
export async function settleOpenModelCalls(
  db: Db,
  opts: { staleSeconds: number; env?: Env; now?: Date; limit?: number; priceTable?: Record<string, PriceEntry> },
): Promise<{ settled: SettledFromSeen[]; unpriced: string[]; failed: { callId: string; error: string }[] }> {
  const env = opts.env ?? process.env;
  const minutes = settleMinutes(env);
  if (!Number.isSafeInteger(opts.staleSeconds) || opts.staleSeconds < 1) throw new CreditsError('staleSeconds must be a whole number of at least 1', 'invalid');
  const table = opts.priceTable ?? loadPriceTable(env);
  const due = `c.outcome = 'open' and c.proxy_instance is not null and c.seen_usage is not null
               and c.opened_at < t.now - make_interval(mins => $2) and ${PROXY_GONE('c', '$3')}`;
  const { rows } = await db.query(
    `with t as (select coalesce($1::timestamptz, now()) as now)
     select c.call_id from credit_model_calls c, t where ${due} order by c.opened_at, c.call_id limit $4`,
    [opts.now ?? null, minutes, opts.staleSeconds, opts.limit ?? 500],
  );
  const settled: SettledFromSeen[] = [];
  const unpriced: string[] = [];
  const failed: { callId: string; error: string }[] = [];
  for (const { call_id: callId } of rows as { call_id: string }[]) {
    try {
      const r = await atomically(db, async (tx) => {
        const call = await lockCall(tx, callId);
        const still = await tx.query(`with t as (select coalesce($1::timestamptz, now()) as now) select 1 from credit_model_calls c, t where c.call_id = $4 and ${due}`, [opts.now ?? null, minutes, opts.staleSeconds, callId]);
        if (!still.rows.length) return null; // settled meanwhile, or its proxy beat again
        const seen = seenUsageOf(call.seenUsage);
        const p = seen ? priceReading(seen, call.model, table) : null;
        if (!seen || !p || !p.ok) {
          await tx.query(
            `insert into alerts (kind, operation_key, detail) values ('model_call_open', 'model_call_open:' || $1, $2::jsonb)
             on conflict (operation_key) where kind = 'model_call_open' do nothing`,
            [callId, JSON.stringify({ callId, creatorId: call.creatorId, projectId: call.projectId, runId: call.runId, model: call.model, openedAt: call.openedAt, proxyInstance: call.proxyInstance, usageSeen: true,
              reason: `a model call is still open, its billing proxy is gone, and the usage it recorded cannot be priced (${p && !p.ok ? p.reason : 'the record is not well formed'}): nothing charged; settle it by hand (settleModelCallByHand) at the provider's cost` })],
          );
          return 'unpriced' as const;
        }
        const cost = p.costUsdMicros;
        let entryId: number | null = null;
        if (cost > 0) {
          const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: call.kind, providerCostUsdMicros: cost, idempotencyKey: `model_call:${callId}` }, { env });
          entryId = w.entry.id;
        }
        const seenAt = call.seenAt ? call.seenAt.toISOString() : 'unknown';
        const reason = clip(`settled automatically from partial usage: the billing proxy (${call.proxyInstance}) stopped while the reply was streaming; charged for what the provider had reported by ${seenAt} (input ${seen.inputTokens}, cache read ${seen.cacheReadInputTokens}, cache writes ${seen.cacheWrite5mInputTokens + seen.cacheWrite1hInputTokens}, output ${seen.outputTokens} tokens); the provider's true figure may be higher: output generated after that moment is not counted${seen.unpricedReason ? `; a floor: ${seen.unpricedReason}` : ''}${p.note ? `; ${p.note}` : ''}`, 4000);
        await tx.query(
          `update credit_model_calls set outcome = 'charged_late', partial = true, cost_usd_micros = $2, entry_id = $3, usage = seen_usage, reason = $4 where call_id = $1`,
          [callId, cost, entryId, reason],
        );
        await tx.query(
          `insert into alerts (kind, operation_key, detail) values ('model_call_settled_partial', 'model_call_settled_partial:' || $1, $2::jsonb)
           on conflict (operation_key) where kind = 'model_call_settled_partial' do nothing`,
          [callId, JSON.stringify({
            callId, creatorId: call.creatorId, projectId: call.projectId, runId: call.runId, model: call.model, proxyInstance: call.proxyInstance,
            providerRequestId: call.providerRequestId, openedAt: call.openedAt, seenAt, costUsdMicros: cost, entryId,
            inputTokens: seen.inputTokens, cacheReadInputTokens: seen.cacheReadInputTokens, cacheWriteInputTokens: seen.cacheWrite5mInputTokens + seen.cacheWrite1hInputTokens, outputTokens: seen.outputTokens,
            reason: `charged ${cost} millionths of a dollar for this call from the usage its billing proxy recorded before it stopped; the provider's true figure may be slightly higher (the output written after ${seenAt} is not counted). A correction is the team's (a refund, REQ-PROD-64).`,
          })],
        );
        return { callId, creatorId: call.creatorId, projectId: call.projectId, costUsdMicros: cost, entryId, usage: seen } satisfies SettledFromSeen;
      });
      if (r === 'unpriced') unpriced.push(callId);
      else if (r) settled.push(r);
    } catch (e) {
      failed.push({ callId, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return { settled, unpriced, failed };
}

/**
 * The team settles by hand a model call left open (a crash between the reply and the deduction) or abandoned with
 * nothing deducted (C3-1): `costUsdMicros` (the provider's cost, from its console or logs, or the measured cost on the
 * record; 0 if it billed nothing) is deducted as the call's charge (key model_call:<call id>, the call's kind) and the
 * call is settled charged_by_hand, recording who and why, in one transaction. A replay with the same cost returns the
 * record (also when the charge-pending sweep took that cost first); a call already settled otherwise throws
 * `already_settled`.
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
    if (call.outcome !== 'open' && !(call.outcome === 'abandoned' && call.entryId === null)) {
      if (call.outcome === 'charged_by_hand' && call.costUsdMicros === cost) return call;
      // The sweep took the measured cost first: the same cost stated by hand changes nothing.
      if (call.outcome === 'charged_late' && call.costUsdMicros === cost) return call;
      if (call.outcome === 'charged_late' && call.partial) {
        throw new CreditsError(`model call ${callId} was settled automatically from the usage its billing proxy saw before it stopped (${call.costUsdMicros} millionths of a dollar${call.topupCostUsdMicros ? `, and the rest, ${call.topupCostUsdMicros}, when the proxy came back` : ''}); a correction is a refund or a charge of its own, not a second settlement`, 'already_settled');
      }
      throw new CreditsError(`model call ${callId} is already settled (${call.outcome})`, 'already_settled');
    }
    let entryId: number | null = null;
    if (cost > 0) {
      const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: call.kind, providerCostUsdMicros: cost, idempotencyKey: `model_call:${callId}` }, { env: opts.env });
      entryId = w.entry.id;
    }
    const { rows } = await tx.query(
      `update credit_model_calls set outcome = 'charged_by_hand', cost_usd_micros = $2, entry_id = $3, settled_by = $4, reason = $5, provider_request_id = $6 where call_id = $1 returning *`,
      [callId, cost, entryId, settledBy, reason, clip(input.providerRequestId ?? null, 200)],
    );
    return toRecord(rows[0]);
  });
}

/** Takes the pending charge of a call abandoned with its measured cost (C3-1), under the call's row lock. Idempotent. */
async function takePending(tx: Tx, call: ModelCallRecord, env: Env | undefined): Promise<ModelCallRecord> {
  if (call.outcome === 'charged_late') return call;
  const cost = call.costUsdMicros as number;
  let entryId: number | null = null;
  if (cost > 0) {
    const w = await charge(tx, { creatorId: call.creatorId, projectId: call.projectId, kind: call.kind, providerCostUsdMicros: cost, idempotencyKey: `model_call:${call.callId}` }, { env });
    entryId = w.entry.id;
  }
  const { rows } = await tx.query(`update credit_model_calls set outcome = 'charged_late', entry_id = $2 where call_id = $1 returning *`, [call.callId, entryId]);
  return toRecord(rows[0]);
}

/**
 * Calls whose charge is pending (C3-1): abandoned with a measured cost and nothing deducted, oldest first. What
 * chargePendingModelCalls will take.
 */
export async function chargePendingCalls(db: Db, opts: { limit?: number } = {}): Promise<ModelCallRecord[]> {
  const { rows } = await db.query(
    `select * from credit_model_calls where outcome = 'abandoned' and cost_usd_micros is not null and entry_id is null
      order by settled_at, call_id limit $1`,
    [opts.limit ?? 1000],
  );
  return rows.map(toRecord);
}

/**
 * C3-1, the sweep (scheduled by lib/ops' creditsTasks; safe from two processes at once and to repeat): every call
 * abandoned with its measured cost and nothing deducted has that cost deducted now, as the call's own charge (key
 * model_call:<call id>, so at most once whoever runs it), and is settled charged_late, each call in its own
 * transaction under its row lock. A call the team settled meanwhile is left as it is. Returns what it took.
 */
export async function chargePendingModelCalls(
  db: Db,
  opts: { env?: Env; limit?: number } = {},
): Promise<{ charged: ModelCallRecord[]; failed: { callId: string; error: string }[] }> {
  const charged: ModelCallRecord[] = [];
  const failed: { callId: string; error: string }[] = [];
  for (const c of await chargePendingCalls(db, { limit: opts.limit ?? 500 })) {
    try {
      const r = await atomically(db, async (tx) => {
        const call = await lockCall(tx, c.callId);
        if (call.outcome !== 'abandoned' || call.entryId !== null || call.costUsdMicros === null) return null; // settled meanwhile
        return takePending(tx, call, opts.env);
      });
      if (r) charged.push(r);
    } catch (e) {
      failed.push({ callId: c.callId, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return { charged, failed };
}
