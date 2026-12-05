// Alert delivery (REQ-TECH-63): every alert row is posted to ALERT_WEBHOOK_URL, at least once, in the
// order the alerts were written; a failed delivery is recorded and tried again on a later run after a
// back-off; an alert counts as delivered only once the address answered with a 2xx status.
//
// Delivery state lives in alert_delivery_attempts (append-only; `alerts` itself refuses UPDATE).
//
// What is sent, and why only this. The body may go to a chat service, which is outside ViralFarm's
// control and readable by everyone in the channel, so it carries:
//   alertId, kind, jobId, createdAt  ids and a time;
//   creatorId, projectId             ids only (R-37 of docs/DECISIONS-REVIEW.md: so the team can open the creator's
//                                    record, REQ-PROD-79), taken from the detail only when they are uuids;
//   message                          a fixed sentence chosen by the kind (ALERT_SENTENCES), written here;
//   cost                             numbers the detail holds under known names (credits charged, provider cost,
//                                    money paid), formatted here;
//   fields                           every field of the detail, with numbers, booleans, uuids and Stripe-style ids
//                                    kept and every other text or object WITHHELD;
//   text                             one line for a chat service built from the above;
//   stage, code                      for job_failed only, and only when they are one of the known
//                                    stage names and failure codes.
// Never sent: the detail's text values and `operation_key`. detail can hold a worker's raw error text (lib/jobs puts
// the failing attempt's error there), and a raw error can carry a credential, a creator's idea or a provider's reply.
// Whoever needs them reads the alert row (team-only).
//
// A kind with no sentence (a new one) still says its kind and carries its fields; tests/ops-alert-text.spec.ts scans
// lib/ for every kind raised and fails if one has no sentence.
//
// Order: alerts are posted oldest first, and a run stops at the first failure (or at an alert still
// waiting out its back-off), so a later alert is not delivered before an earlier one. But an alert
// holds the later ones back only until it has failed ALERT_BLOCKING_ATTEMPTS times (the phase-3
// Verifier: one alert an address always refuses, for example a 4xx for that one body, would otherwise
// hold back every later alert for ever). After that it is set aside: a run passes over it while it waits
// out its back-off, tries it when it is due, and goes on past it when it fails again. It is never given
// up: it stays undelivered, is retried at most every ALERT_RETRY_MAX_SECONDS, and the health report shows
// it (the oldest undelivered alert and its attempts). Only a set-aside alert can be overtaken.
//
// A batch (phase-4 Verifier, G4): a run reads the alerts not set aside first, oldest first, then the set-aside ones
// that are due, and never reads a set-aside alert still in its back-off (the database leaves it out, and counts it as
// passed over). So however many alerts are set aside, an alert written after them is in the next run's batch: only
// alerts the run will actually try fill it.
//
// Redirects are not followed (a 3xx is a failure): an alert is never carried to an address nobody set.
// The address is never logged or stored: a chat webhook's URL is itself a credential.
import type pg from 'pg';
import { STAGES } from '../jobs/stages';
import type { ProblemReport, ProblemReporter } from '../runner/tools';
import { loadOpsConfig, checkWebhookUrl, type OpsConfig } from './config';
import type { Log } from './log';

/**
 * A plain sentence for each alert kind raised anywhere in lib/: what happened and what the team does about it. The
 * creator, the project and the cost are added to it from the detail (alertPayload). Keep one per kind:
 * tests/ops-alert-text.spec.ts fails on a kind raised in lib/ with no sentence here.
 */
export const ALERT_SENTENCES: Record<string, string> = {
  // The first design's jobs and ledger (lib/jobs, lib/ledger).
  job_failed: 'A job failed for good and everything it recorded against its cap was released.',
  reservation_max_age: 'A job held a reservation longer than RESERVATION_MAX_AGE and was failed by the backstop.',
  actual_cost_over_reservation: 'A stage cost more than it reserved; the excess is borne by ViralFarm.',
  settle_after_release: 'A stage reported its cost after its reservation was released; the cost is borne by ViralFarm.',
  late_cost_over_worst_case: 'A late worker reported a cost above its stage\'s worst case.',
  ended_job_held_budget: 'An ended job still held budget; it has now been released.',
  sweep_error: 'A sweep could not handle one job or operation; the others went on.',
  provider_calls_unconfirmed: 'Provider calls of an attempt that ended without their replies are counted at their worst case, unconfirmed.',
  provider_call_over_worst_case: 'A provider call cost more than the worst case recorded before it was sent.',
  reported_cost_below_calls: 'A stage reported less provider cost than its recorded calls; the calls\' figures were kept.',
  provider_total_mismatch: 'A provider\'s total for a period differs from the cost log by more than the tolerance.',
  // Model calls through the billing proxy (lib/credits, lib/gateway).
  model_call_floor: 'A model call was charged at a floor, not at the tokens the provider reported (its usage was not fully read); check its cost against the provider\'s console.',
  model_call_abandoned: 'A model call\'s charge could not be written; it is kept as a charge pending and taken by the scheduler, or settled by hand if no cost was measured.',
  model_call_open: 'A model call has been open too long: the billing proxy stopped between forwarding it and charging its reply, before any usage of the reply reached it (or what it saw could not be priced), so nothing was charged. Settle it by hand at the provider\'s cost (settleModelCallByHand).',
  model_call_settled_partial: 'A model call\'s billing proxy died while the reply was streaming; the call was charged automatically from the usage the proxy had recorded. The provider\'s true figure may be slightly higher (output after the last record is not counted).',
  model_call_rest_charged: 'A model call settled from partial usage was later measured in full by its billing proxy (it came back); the rest was charged once.',
  gateway_spill_rejected: 'A line of the billing proxy\'s spill file failed its checksum and was not charged; check the file.',
  // Projects (lib/projects).
  project_turn_crashed: 'A worker died during a creator\'s turn; the turn carried on from its last save. What the lost work cost the creator was charged and may be given back by hand.',
  project_turn_failed: 'A creator\'s turn failed and stopped; what it cost was charged.',
  session_record_unresumable: 'The agent\'s saved conversation could not be resumed; the turn started from the project\'s files instead.',
  session_record_write_failed: 'The agent\'s conversation record could not be saved; it is marked incomplete.',
  kept_final_lost: 'A paid final video that was kept for a re-make was lost and dropped; a re-make will render (and charge) it again.',
  screening_failed: 'The screening of what a creator sent failed; nothing was passed to the agent.',
  // Containers (lib/host, for lib/render and lib/commands).
  render_stopped_by_host: 'A render container was stopped by the host (the card\'s watchdog, memory, or the provider). Its running time was charged; credits may be given back by hand.',
  command_container_stopped_by_host: 'A command container was stopped by the host. Its running time was charged; credits may be given back by hand.',
  container_not_started: 'A container could not be started; nothing ran and nothing was charged.',
  // The voice (lib/voice).
  voice_unconfirmed: 'A voice request\'s outcome is unknown (the answer was lost, a time limit passed, or our process stopped while it waited: lib/voice/attempts.ts): its charge stays and it was not retried. Check ElevenLabs\' history and give the credits back if it was not billed.',
  voice_failed: 'Every voice attempt failed without being billed; the charge was given back.',
  voice_provider_out_of_credits: 'ElevenLabs refused ViralFarm\'s own account for lack of credit; voices cannot be made until it is topped up. The creator\'s charge was given back.',
  voice_request_refused: 'ElevenLabs refused a voice request (a key, a permission or the request itself); the charge was given back.',
  voice_charge_not_returned: 'A voice charge that should have been given back could not be (the database failed); give it back by hand.',
  voice_overcharged: 'A voice was charged more than ElevenLabs billed and the difference could not be given back automatically; refund the difference by hand.',
  voice_cost_not_covered: 'ElevenLabs billed more for a voice than the creator could be charged; ViralFarm carries the difference.',
  voice_timings_unusable: 'A voice was made and billed but its word timings and length were unusable; the charge stays.',
  // The agent (lib/runner's report_problem, REQ-PROD-81).
  agent_problem_report: 'The agent reported a problem it could not put right itself, in its own words (in the alert\'s text field: untrusted, the model\'s words, shown only as text). Read it with the creator\'s project.',
  // Payments (lib/payments).
  payment_livemode_refused: 'A live-mode Stripe notice arrived while ViralFarm runs in test mode; it was refused.',
  payment_unknown_object: 'A Stripe notice named an object our key cannot read; nothing was granted.',
  payment_unknown_customer: 'A Stripe notice was for a customer we do not know; nothing was granted.',
  payment_invoice_not_paid: 'A Stripe invoice notice arrived for an invoice that is not paid; nothing was granted.',
  payment_unexpected_invoice: 'A paid invoice was not a plan\'s monthly invoice; nothing was granted.',
  payment_unknown_price: 'A payment was for a price that is not one of our plans or packs; nothing was granted.',
  payment_amount_mismatch: 'A payment\'s amount or currency did not match the plan or pack; nothing was granted.',
  payment_duplicate_subscription_paid: 'A creator paid for a second subscription, which was cancelled; nothing was granted for it, and it was NOT refunded automatically (see why). Decide and refund by hand.',
  payment_duplicate_refunded: 'A creator paid twice for the same plan; the second subscription was cancelled and its payment returned through Stripe (decision 117). Nothing was granted for it.',
  payment_second_subscription: 'A creator held two subscriptions; every one but the oldest in good standing was cancelled at Stripe.',
  payment_month_already_started: 'A plan payment arrived for a month already started; nothing was granted. Refund it or grant by hand.',
  payment_late_invoice: 'A plan payment arrived for a month before one already started; nothing was granted. Decide by hand.',
  payment_first_payment_failed: 'A creator\'s first plan payment failed; the plan is not active.',
  payment_renewal_failed: 'A creator\'s plan renewal failed; Stripe will retry.',
  payment_unknown_checkout: 'A completed payment page was not one we opened; nothing was granted.',
  payment_checkout_mismatch: 'A completed payment page did not match what we opened; nothing was granted.',
  payment_unexpected_checkout: 'A completed pack payment had no payment id; nothing was granted.',
  payment_pack_without_plan: 'A creator paid for a credit pack without a paid plan; nothing was granted. Refund it or grant by hand.',
  payment_async_failed: 'A delayed pack payment failed; nothing was granted.',
  payment_subscription_cancelled: 'A creator\'s plan was cancelled and has ended; plan credits above what the plan keeps after it ends (PLAN_END_KEEP_CREDITS) were removed once (decisions 102, 112).',
  payment_plan_lapsed_unpaid: 'A creator\'s plan lapsed unpaid after Stripe\'s retries; plan credits above what the plan keeps after it ends (PLAN_END_KEEP_CREDITS) were removed once (decisions 102, 112).',
  payment_plan_end_unknown_price: 'A creator\'s plan ended, but its price is no longer in the plans setting; nothing was removed. Decide by hand.',
  payment_refunded: 'A payment was refunded at Stripe; the credits it bought were NOT taken back.',
  payment_disputed: 'A payment was disputed at Stripe; the credits it bought were NOT taken back. Answer the dispute in Stripe.',
  // Programs and providers, from heartbeats (lib/ops/watch.ts; chaos finding 5).
  program_down: 'Fewer copies of a program are running than expected (EXPECTED_PROGRAMS): its heartbeats stopped. Start it again or find why it cannot start.',
  program_died: 'A copy of a program stopped without a normal stop (killed, crashed, frozen, or its machine gone). Work it held is taken up by another copy; check its log.',
  clock_skew: 'A program\'s clock is far from the database\'s clock. Fix the machine\'s time.',
  queue_stalled: 'Creators\' work has waited in the queue and no worker has taken any for a while. Check that workers run and can reach the database.',
  model_provider_failing: 'Many requests to the model provider failed (errors, overload, unreachable or hung) in the last minute. Creators\' work is slowed or stopped; check the provider\'s status.',
  model_provider_slow: 'Many requests to the model provider were slow to answer in the last minute. Creators\' work is slowed; check the provider\'s status.',
  database_unreachable: 'Programs lost their connections to the database (it restarted, dropped them, or could not be reached) and have reached it again; work in flight was retried or carried on from its last save. If it happens often, check the database.',
};
const FALLBACK_MESSAGE = (kind: string) => `An alert of kind ${kind} was raised; it has no sentence of its own yet: read its fields.`;
const IDENT = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A Stripe-style id (in_..., sub_..., cus_..., evt_...): safe to pass on. */
const STRIPE_ID = /^[a-z]{2,8}_[A-Za-z0-9]{1,100}$/;
const FAILURE_CODES = ['attempts_exhausted', 'stuck', 'internal'];
const STAGE_NAMES: readonly string[] = STAGES;

export type SafeValue = string | number | boolean | null;

/** The JSON body posted for one alert. */
export interface AlertPayload {
  source: 'viralfarm';
  alertId: number;
  kind: string;
  jobId: string | null;
  /** The creator the alert is about (a uuid), or null. */
  creatorId: string | null;
  /** The project the alert is about (a uuid), or null. */
  projectId: string | null;
  createdAt: string;
  message: string;
  /** What the alert says it cost, in words ("charged to the creator: 38 credits; provider cost: $0.0019"), or null. */
  cost: string | null;
  /** The detail's fields: numbers, booleans, uuids and Stripe-style ids kept; any other value withheld. */
  fields: Record<string, SafeValue>;
  /** One line for a chat service: kind, sentence, creator, project, cost, references and time. */
  text: string;
  stage?: string;
  code?: string;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const group = (n: number, decimals: number) => n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: decimals });
const credits = (micro: number) => `${group(micro / 1_000_000, 2)} credits`;
const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 6 : 4).replace(/0{1,2}$/, '')}`;

/** Known cost fields of an alert's detail, and how each is said. Amounts in cents go with the detail's currency. */
const CREDIT_FIELDS: [string, string][] = [
  ['microCredits', 'charged to the creator'],
  ['microCreditsStanding', 'still charged'],
  ['lostMicroCredits', 'of that, for work lost'],
];
const USD_FIELDS: [string, string][] = [
  ['providerCostUsdMicros', 'provider cost'],
  ['lostProviderCostUsdMicros', 'provider cost of the lost work'],
  ['costUsdMicros', 'provider cost'],
  ['measuredCostUsdMicros', 'measured provider cost'],
  ['chargedUsdMicros', 'charged at'],
  ['billedUsdMicros', 'billed by the provider'],
  ['differenceUsdMicros', 'difference'],
  ['remainderUsdMicros', 'not covered'],
];
const CENT_FIELDS: [string, string][] = [['paid', 'paid'], ['amount', 'amount'], ['amountRefunded', 'refunded']];

function costOf(d: Record<string, unknown>): string | null {
  const parts: string[] = [];
  for (const [k, label] of CREDIT_FIELDS) { const v = num(d[k]); if (v !== null) parts.push(`${label}: ${credits(v)}`); }
  for (const [k, label] of USD_FIELDS) { const v = num(d[k]); if (v !== null) parts.push(`${label}: ${usd(v)}`); }
  const cur = typeof d.currency === 'string' && /^[a-z]{3}$/.test(d.currency) ? d.currency.toUpperCase() : null;
  for (const [k, label] of CENT_FIELDS) { const v = num(d[k]); if (v !== null && cur) parts.push(`${label}: ${(v / 100).toFixed(2)} ${cur}`); }
  const end = d.planEnd && typeof d.planEnd === 'object' ? (d.planEnd as Record<string, unknown>) : null;
  const expired = end ? num(end.expiredMicroCredits) : null;
  if (expired !== null) parts.push(`removed at the plan's end: ${group(expired / 1_000_000, 2)} plan credits`);
  return parts.length ? parts.join('; ') : null;
}

function safeFields(d: Record<string, unknown>): Record<string, SafeValue> {
  const out: Record<string, SafeValue> = {};
  for (const [k, v] of Object.entries(d).slice(0, 40)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string') out[k] = isUuid(v) || STRIPE_ID.test(v) ? v : '(text withheld)';
    else out[k] = '(withheld)';
  }
  return out;
}

/** Builds the body from an alert row. Nothing of `detail` is passed on but uuids, Stripe-style ids, numbers and flags. */
export function alertPayload(row: { id: number | string; kind: string; job_id: string | null; created_at: Date; detail?: unknown }): AlertPayload {
  const kind = IDENT.test(row.kind) ? row.kind : 'unknown';
  const jobId = row.job_id && UUID.test(row.job_id) ? row.job_id : null;
  const d = row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail) ? (row.detail as Record<string, unknown>) : {};
  const creatorId = isUuid(d.creatorId) ? d.creatorId : isUuid(d.creator) ? d.creator : null;
  const projectId = isUuid(d.projectId) ? d.projectId : isUuid(d.project) ? d.project : null;
  const message = ALERT_SENTENCES[kind] ?? FALLBACK_MESSAGE(kind);
  const cost = costOf(d);
  const fields = safeFields(d);
  const refs = Object.entries(fields)
    .filter(([k, v]) => !['creatorId', 'creator', 'projectId', 'project'].includes(k) && typeof v === 'string' && v !== '(text withheld)' && v !== '(withheld)')
    .map(([k, v]) => `${k} ${v}`);
  const createdAt = new Date(row.created_at).toISOString();
  const text = [
    `[ViralFarm alert ${kind}] ${message}`,
    creatorId ? `Creator ${creatorId}${projectId ? `, project ${projectId}` : ''}.` : projectId ? `Project ${projectId}.` : '',
    jobId ? `Job ${jobId}.` : '',
    cost ? `Cost: ${cost}.` : 'No cost is recorded with this alert.',
    refs.length ? `Refs: ${refs.slice(0, 8).join(', ')}.` : '',
    createdAt,
  ].filter(Boolean).join(' ');
  const p: AlertPayload = { source: 'viralfarm', alertId: Number(row.id), kind, jobId, creatorId, projectId, createdAt, message, cost, fields, text };
  if (kind === 'job_failed') {
    if (typeof d.stage === 'string' && STAGE_NAMES.includes(d.stage)) p.stage = d.stage;
    if (typeof d.code === 'string' && FAILURE_CODES.includes(d.code)) p.code = d.code;
  }
  return p;
}

export interface DeliverOptions {
  /** Where to post. Undefined: nothing is sent, alerts stay undelivered. */
  webhookUrl: string | undefined;
  /** For tests; default the global fetch. */
  fetch?: typeof fetch;
  /** The instant for back-off and the attempt's time, for tests; default the database's clock. */
  now?: Date;
  config?: OpsConfig;
  log?: Log;
}

export interface DeliverResult {
  configured: boolean;
  /** Another delivery run held the lock; this one did nothing. */
  busy: boolean;
  attempted: number;
  delivered: number;
  failed: number;
  /** The run stopped at an alert still waiting out its back-off. */
  waitingForBackoff: boolean;
  /** Set-aside alerts (failed ALERT_BLOCKING_ATTEMPTS times or more) passed over while in back-off. */
  passedOver: number;
  /** Alerts still undelivered after this run. */
  undelivered: number;
}

/** The wait before the next try of an alert that has failed `failures` times. */
export function backoffSeconds(failures: number, config: Pick<OpsConfig, 'alertRetryBaseSeconds' | 'alertRetryMaxSeconds'>): number {
  if (failures <= 0) return 0;
  const exp = Math.min(failures - 1, 30);
  return Math.min(config.alertRetryBaseSeconds * 2 ** exp, config.alertRetryMaxSeconds);
}

const LOCK_KEY = 'viralfarm.ops.deliver_alerts';

/**
 * Each alert with its delivery state: the same rows as the view ops_private.alert_delivery_state
 * (supabase/migrations/20261204030000_ops.sql; keep the two in step), read from the two public tables service_role
 * may read. The scheduler runs as service_role (lib/db's servicePool), and ops_private is the owner's alone
 * (REQ-TECH-62's test), so delivery may not read the view.
 */
const ALERT_DELIVERY_STATE = `(select a.id as alert_id, a.kind, a.job_id, a.created_at,
       s.attempted_at as delivered_at, coalesce(n.attempts, 0)::int as attempts,
       l.attempted_at as last_attempt_at, l.http_status as last_http_status, l.error as last_error
  from public.alerts a
  left join public.alert_delivery_attempts s on s.alert_id = a.id and s.ok
  left join lateral (select count(*) as attempts from public.alert_delivery_attempts d where d.alert_id = a.id) n on true
  left join lateral (select d.attempted_at, d.http_status, d.error from public.alert_delivery_attempts d
                      where d.alert_id = a.id order by d.attempt_no desc limit 1) l on true)`;

async function countUndelivered(db: pg.Pool | pg.PoolClient): Promise<number> {
  const r = await db.query(`select count(*)::int as n from ${ALERT_DELIVERY_STATE} s where s.delivered_at is null`);
  return r.rows[0].n;
}

/** Posts one body; returns the attempt's outcome as stored (a code, never the reply). */
async function post(
  f: typeof fetch,
  url: string,
  body: AlertPayload,
  timeoutMs: number,
): Promise<{ ok: boolean; httpStatus: number | null; error: string | null }> {
  try {
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The reply is never read: drain it only so the connection can be reused.
    await res.body?.cancel().catch(() => {});
    const status = res.status;
    if (status >= 200 && status <= 299) return { ok: true, httpStatus: status, error: null };
    const valid = status >= 100 && status <= 599 ? status : null;
    if (status >= 300 && status <= 399) return { ok: false, httpStatus: valid, error: `redirect_${status}` };
    return { ok: false, httpStatus: valid, error: valid ? `http_${status}` : 'bad_status' };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, httpStatus: null, error: 'timeout' };
    return { ok: false, httpStatus: null, error: 'network' };
  }
}

/**
 * One delivery run. Takes a database lock first, so two runs never post at the same time (a run that
 * finds it taken does nothing and returns busy). Pass a pool: the lock is held on one connection for
 * the run, and each attempt is recorded on another as soon as it is known.
 */
export async function deliverAlerts(db: pg.Pool, options: DeliverOptions): Promise<DeliverResult> {
  const config = options.config ?? loadOpsConfig();
  const url = checkWebhookUrl(options.webhookUrl);
  const result: DeliverResult = {
    configured: url !== undefined, busy: false, attempted: 0, delivered: 0, failed: 0, waitingForBackoff: false, passedOver: 0, undelivered: 0,
  };
  if (url === undefined) {
    result.undelivered = await countUndelivered(db);
    return result;
  }
  const f = options.fetch ?? fetch;
  const lock = await db.connect();
  try {
    await lock.query('begin');
    // Holds the delivery lock while posting (each post has its own time limit): idle by design, so lib/db's
    // idle-in-transaction limit (R-28) is lifted for this transaction alone.
    await lock.query(`set local idle_in_transaction_session_timeout = 0`);
    const got = await lock.query(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok`, [LOCK_KEY]);
    if (!got.rows[0].ok) {
      result.busy = true;
      await lock.query('rollback');
      result.undelivered = await countUndelivered(db);
      return result;
    }
    // A set-aside alert (failed alertBlockingAttempts times or more) still in its back-off: the wait is
    // backoffSeconds(attempts), computed the same way in SQL.
    const inBackoff = `s.attempts >= $3 and s.last_attempt_at
        + make_interval(secs => least($4::numeric * power(2::numeric, least(s.attempts - 1, 30)), $5::numeric)::double precision)
        > coalesce($2::timestamptz, now())`;
    const pending = await db.query(
      `select s.alert_id, s.kind, s.job_id, s.created_at, s.attempts, s.last_attempt_at, a.detail,
              coalesce($2::timestamptz, now()) as now
         from ${ALERT_DELIVERY_STATE} s join public.alerts a on a.id = s.alert_id
        where s.delivered_at is null and not (${inBackoff})
        order by (s.attempts >= $3), s.alert_id
        limit $1`,
      [config.alertDeliveryBatch, options.now ?? null, config.alertBlockingAttempts, config.alertRetryBaseSeconds, config.alertRetryMaxSeconds],
    );
    const passed = await db.query(
      `select count(*)::int as n from ${ALERT_DELIVERY_STATE} s
        where s.delivered_at is null and ${inBackoff} and $1::int is not null`,
      [config.alertDeliveryBatch, options.now ?? null, config.alertBlockingAttempts, config.alertRetryBaseSeconds, config.alertRetryMaxSeconds],
    );
    result.passedOver = passed.rows[0].n;
    for (const row of pending.rows) {
      const attempts: number = row.attempts;
      const setAside = attempts >= config.alertBlockingAttempts;
      if (attempts > 0) {
        const due = new Date(row.last_attempt_at).getTime() + backoffSeconds(attempts, config) * 1000;
        if (due > new Date(row.now).getTime()) {
          if (setAside) {
            result.passedOver++;
            continue;
          }
          result.waitingForBackoff = true;
          break;
        }
      }
      const body = alertPayload({ id: row.alert_id, kind: row.kind, job_id: row.job_id, created_at: row.created_at, detail: row.detail });
      const outcome = await post(f, url, body, config.alertDeliveryTimeoutMs);
      result.attempted++;
      // Recorded at once, on its own: a crash after a success at most sends it again (at least once).
      await db.query(
        `insert into public.alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status, error)
         values ($1, $2, coalesce($3::timestamptz, now()), $4, $5, $6)
         on conflict do nothing`,
        [row.alert_id, attempts + 1, options.now ?? null, outcome.ok, outcome.httpStatus, outcome.error],
      ).catch((e: { code?: string }) => {
        // Another writer recorded it delivered meanwhile (only possible without this lock): fine.
        if (e.code !== '23505') throw e;
      });
      if (outcome.ok) {
        result.delivered++;
        options.log?.('info', 'alert delivered', { alertId: Number(row.alert_id), kind: body.kind, httpStatus: outcome.httpStatus ?? undefined });
      } else {
        result.failed++;
        options.log?.('warn', 'alert delivery failed; will retry after back-off', {
          alertId: Number(row.alert_id), kind: body.kind, code: outcome.error ?? undefined, httpStatus: outcome.httpStatus ?? undefined,
          count: attempts + 1,
        });
        // Still within its blocking failures: stop, so nothing overtakes it. Set aside now: go on.
        if (attempts + 1 < config.alertBlockingAttempts) break;
      }
    }
    await lock.query('commit');
  } catch (e) {
    await lock.query('rollback').catch(() => {});
    throw e;
  } finally {
    lock.release();
  }
  result.undelivered = await countUndelivered(db);
  return result;
}

/** REQ-PROD-81: the alert kind of an agent's report to the team. */
export const AGENT_REPORT_ALERT = 'agent_problem_report';

/**
 * REQ-PROD-81: lib/runner's ProblemReporter on the alerts table: each report one alert of kind agent_problem_report,
 * naming the creator, the project and the turn, with the agent's text as it was given (already cleaned and cut by the
 * runner: lib/runner cleanReportText). The text is UNTRUSTED (the model's words, which the creator's material can
 * steer): it is passed as a query parameter inside JSON, never put into SQL or markup, and the delivered alert
 * withholds it like every other text (alertPayload). Whoever shows it shows it as text. Throws if the row is not written.
 */
export function alertingProblemReporter(db: Pick<pg.Pool, 'query'>): ProblemReporter {
  return {
    async report(r: ProblemReport): Promise<void> {
      const detail = { creatorId: r.creatorId, projectId: r.projectId, turnId: r.turnId, reportNumber: r.number, characters: r.characters, truncated: r.truncated, text: r.text };
      await db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [AGENT_REPORT_ALERT, JSON.stringify(detail)]);
    },
  };
}
