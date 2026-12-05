// The receiver for Stripe's notices (webhooks): a plain Node http handler a server can mount at one path.
//
// For every request: read the RAW body (at most maxBodyBytes); check Stripe-Signature against STRIPE_WEBHOOK_SECRET
// and the timestamp's tolerance (signature.ts); refuse anything else with 400 and do nothing. Then:
//   - a Connect event (`account` set) or a live-mode event (livemode true) is refused: test mode only, for now;
//   - an event id already handled does nothing (payments_events); two deliveries of one event at once are serialized
//     on a transaction lock on its id, so the second finds the first's record;
//   - the objects the event names are fetched again from Stripe's API with our key (Stripe: "you can retrieve the
//     invoice, charge, and subscription objects with the information from invoice.paid if you receive this event
//     first"): so the order notices arrive in does not matter, an object of another account or mode is not found,
//     and nothing in the notice itself is trusted beyond its event id, type and the object's id;
//   - every write it causes (the credits, the record of what was granted, the subscription's state, alerts and the
//     event's own record) is made in ONE database transaction. A crash before the commit leaves nothing, and
//     Stripe's next delivery does it all; after the commit, a delivery again does nothing.
//
// What a payment grants is decided from our own settings and records, never from the notice: an upgrade's paid invoice
// (billing_reason subscription_update, REQ-MON-16) adds its plan's monthly credits with no trim (lib/credits
// grantPlanChange); any other plan invoice grants its plan's monthly credits (the plan found by the line's price id in the list of plans, decision 103) through
// lib/credits' startBillingMonth, with that plan's cap, for the billing month its plan line's period starts in (UTC),
// and only if the invoice is paid, quantity one, at that plan's price and currency.
//
// When a plan ends (decision 102: the subscription canceled, incomplete_expired or unpaid; not a duplicate we cancelled;
// no other plan of the creator active, trialing or past_due, at Stripe now or as stored), lib/credits' endPlan trims the
// plan credits once to the ended plan's planEndKeepCredits (decision 112) and grants nothing. A paid invoice whose subscription has already ended (a
// notice arriving after the end's) is granted and then trimmed the same way, so the order of notices does not matter. A pack grants the credits recorded when WE opened its page, if the paid session matches that record's
// price, amount and currency. Anything else is recorded and raised to the team (an `alerts` row), never guessed.
//
// Refunds, disputes, failed renewals and cancellations are recorded and raised; credits already granted are NOT
// taken back (the owner decides; DECISIONS-PENDING 92: "refunds and disputes are handled by hand for the pilot").
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { endPlan, grantPlanChange, purchaseCredits, startBillingMonth } from '../credits';
import { MICRO_CREDITS_PER_CREDIT } from '../credits/money';
import type { Tx } from '../credits/db';
import { planOfPrice, readPlans, readWebhookSecret, type Env, type PlanSetting } from './config';
import { PaymentsError, SignatureError } from './errors';
import { ACTIVE_STATUSES } from './plan';
import { checkRoleName, lockCreator, withRole } from './role';
import { verifyStripeSignature } from './signature';
import type { StripeClient, StripeObject } from './stripe';
import { fetchSubscription, isLive, listSubscriptions, settleDuplicates, type Settled, type SubscriptionCopy } from './subscriptions';
import { claimCreator, NOTICE_WAIT_MS, releaseClaim, STRIPE_WORK_MS } from './claim';

export interface WebhookDeps {
  pool: pg.Pool;
  stripe: StripeClient;
  /** Where settings are read from (STRIPE_WEBHOOK_SECRET, the plan, lib/credits' settings); process.env by default. */
  env?: Env;
  toleranceSeconds?: number;
  /** Seconds since the epoch; for tests of the timestamp tolerance. */
  nowSeconds?: () => number;
  /** Largest body accepted, in bytes (default 1 MiB). */
  maxBodyBytes?: number;
  /** Called with a short line when a request is refused or fails; never with a secret or a body. Default: nothing. */
  log?: (line: string) => void;
  /**
   * A role to `set local role` to before EVERY statement the receiver runs (e.g. 'service_role'): each read before the
   * event's transaction runs in a short transaction of its own that switches first (role.ts). Supabase's session pooler
   * ignores a `-c role=...` connection option (docs/research/supabase-first-apply-2026-12-05.md), so a server
   * connecting as another user sets the role here. Unset: the connection's own role.
   */
  dbRole?: string;
}

/** What handling an event did; also stored as payments_events.outcome. */
export type Outcome =
  | 'granted' // credits granted (a plan month or a pack)
  | 'recorded' // state recorded (a subscription, a completed plan checkout), nothing to grant
  | 'awaiting_payment' // a pack's page completed with a payment still pending (a delayed payment method)
  | 'alerted' // recorded and raised to the team; nothing granted
  | 'duplicate_payment' // another event for a payment already granted: nothing done
  | 'ignored' // a type we do not act on
  | 'refused_livemode'; // a live-mode event while we run in test mode

export interface HandleResult {
  outcome: Outcome | 'duplicate_event';
  creatorId: string | null;
  /** Kinds of the alerts raised. */
  alerts: string[];
}

export interface StripeEvent {
  id: string;
  object: 'event';
  type: string;
  livemode: boolean;
  account?: string;
  /** When Stripe made the event (seconds since the epoch); signed with the rest of the body. */
  created?: number;
  data: { object: { id: string; object?: string } & Record<string, unknown> };
}

/** Parses and checks the shape of an event body (after its signature was checked). */
export function parseEvent(body: Buffer): StripeEvent {
  const e = JSON.parse(body.toString('utf8'));
  if (!e || typeof e !== 'object' || e.object !== 'event') throw new Error('not a Stripe event');
  if (typeof e.id !== 'string' || !/^evt_[A-Za-z0-9_]{1,250}$/.test(e.id)) throw new Error('event id missing or malformed');
  if (typeof e.type !== 'string' || e.type.length > 200) throw new Error('event type missing');
  if (typeof e.livemode !== 'boolean') throw new Error('event livemode missing');
  if (!e.data || typeof e.data.object !== 'object' || typeof e.data.object.id !== 'string') throw new Error('event data.object missing');
  return e as StripeEvent;
}

// ---------------------------------------------------------------------------------------------
// The http handler
// ---------------------------------------------------------------------------------------------

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += b.length;
    if (size > max) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/**
 * The handler to mount at the webhook's path. 200 when the event was handled (or had been); 400 for a request that is
 * not a verified Stripe event of ours (bad signature, too old, malformed, Connect, live mode); 405, 413; 500 when
 * handling failed, so Stripe delivers it again.
 */
export function createStripeWebhookHandler(deps: WebhookDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const log = deps.log ?? (() => {});
  return async (req, res) => {
    try {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const body = await readBody(req, deps.maxBodyBytes ?? 1024 * 1024);
      if (body === null) {
        send(res, 413, { error: 'body too large' });
        req.destroy();
        return;
      }
      const env = deps.env ?? process.env;
      const secret = readWebhookSecret(env);
      try {
        verifyStripeSignature(body, req.headers['stripe-signature'], secret, {
          toleranceSeconds: deps.toleranceSeconds,
          nowSeconds: deps.nowSeconds?.(),
        });
      } catch (e) {
        if (e instanceof SignatureError) {
          log(`stripe webhook: refused, signature ${e.reason}`);
          return send(res, 400, { error: 'signature', reason: e.reason });
        }
        throw e;
      }
      let event: StripeEvent;
      try {
        event = parseEvent(body);
      } catch (e) {
        log(`stripe webhook: refused, ${(e as Error).message}`);
        return send(res, 400, { error: 'malformed event' });
      }
      if (event.account !== undefined && event.account !== null) {
        log(`stripe webhook: refused Connect event ${event.id}`);
        return send(res, 400, { error: 'events of other accounts are refused' });
      }
      const r = await handleStripeEvent(deps, event);
      if (r.outcome === 'refused_livemode') return send(res, 400, { error: 'live-mode events are refused (test mode only)' });
      return send(res, 200, { received: true, outcome: r.outcome });
    } catch (e) {
      log(`stripe webhook: failed, ${(e as Error).name}: ${(e as Error).message}`.slice(0, 500));
      return send(res, 500, { error: 'not handled; deliver again' });
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Handling one verified event
// ---------------------------------------------------------------------------------------------

/** What an event's handling writes, decided from what was fetched; run inside the event's transaction. */
type Apply = (tx: Tx, ctx: Ctx) => Promise<{ outcome: Outcome; creatorId: string | null; detail: Record<string, unknown> }>;

interface Ctx {
  event: StripeEvent;
  env: Env;
  alerts: string[];
  alert(kind: string, detail: Record<string, unknown>): Promise<void>;
}

const RETRYABLE = new Set(['40001', '40P01']);

async function alreadyHandled(db: Tx, eventId: string): Promise<boolean> {
  const { rows } = await db.query(`select 1 from public.payments_events where event_id = $1`, [eventId]);
  return rows.length > 0;
}

/** Handles a verified event: idempotent by event id, one transaction. Exported for servers that verify elsewhere. */
export async function handleStripeEvent(deps: WebhookDeps, event: StripeEvent): Promise<HandleResult> {
  const env = deps.env ?? process.env;
  checkRoleName(deps.dbRole);
  if (await withRole(deps.pool, deps.dbRole, (tx) => alreadyHandled(tx, event.id))) return { outcome: 'duplicate_event', creatorId: null, alerts: [] };

  let apply: Apply;
  if (event.livemode) {
    apply = async (_tx, ctx) => {
      await ctx.alert('payment_livemode_refused', { type: event.type, object: event.data.object.id });
      return { outcome: 'refused_livemode', creatorId: null, detail: {} };
    };
  } else {
    apply = await prepare(deps, event, env);
  }
  return applyEvent(deps, event, env, apply);
}

/** The event's one transaction: everything it writes, and its own record. Retried on a serialization failure. */
async function applyEvent(deps: WebhookDeps, event: StripeEvent, env: Env, apply: Apply): Promise<HandleResult> {
  for (let attempt = 1; ; attempt++) {
    const client = await deps.pool.connect();
    try {
      await client.query('begin isolation level read committed');
      if (deps.dbRole) await client.query(`set local role ${deps.dbRole}`);
      // Two deliveries of one event at once: the second waits here, then finds the first's record.
      await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 7041))`, [event.id]);
      if (await alreadyHandled(client, event.id)) {
        await client.query('rollback');
        return { outcome: 'duplicate_event', creatorId: null, alerts: [] };
      }
      const alerts: string[] = [];
      const ctx: Ctx = {
        event,
        env,
        alerts,
        alert: async (kind, detail) => {
          alerts.push(kind);
          await client.query(`insert into public.alerts (kind, operation_key, detail) values ($1, $2, $3::jsonb)`, [
            kind,
            `stripe_event:${event.id}`,
            JSON.stringify({ event: event.id, type: event.type, ...detail }),
          ]);
        },
      };
      const r = await apply(client, ctx);
      await client.query(
        `insert into public.payments_events (event_id, type, livemode, outcome, creator_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)`,
        [event.id, event.type, event.livemode, r.outcome, r.creatorId, JSON.stringify({ object: event.data.object.id, alerts, ...r.detail })],
      );
      await client.query('commit');
      return { outcome: r.outcome, creatorId: r.creatorId, alerts };
    } catch (e) {
      await client.query('rollback').catch(() => {});
      if (!RETRYABLE.has((e as { code?: string }).code ?? '') || attempt >= 5) throw e;
    } finally {
      client.release();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Reading Stripe objects
// ---------------------------------------------------------------------------------------------

const idOf = (v: unknown): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : null);

/** The price of an invoice line, in the shapes of recent API versions (pricing.price_details.price) and older ones. */
function linePrice(line: any): string | null {
  return idOf(line?.pricing?.price_details?.price) ?? idOf(line?.price) ?? idOf(line?.plan);
}

/** The subscription an invoice belongs to: parent.subscription_details.subscription (2025-03-31 and later), else subscription. */
function invoiceSubscription(inv: StripeObject): string | null {
  return idOf(inv.parent?.subscription_details?.subscription) ?? idOf(inv.subscription);
}

function utcMonth(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** A read before the event's transaction: in a transaction of its own, after the role switch. */
function readAs<T>(deps: WebhookDeps, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withRole(deps.pool, deps.dbRole, fn);
}

async function creatorOfCustomer(deps: WebhookDeps, customer: string | null): Promise<string | null> {
  if (!customer) return null;
  return readAs(deps, async (tx) => {
    const { rows } = await tx.query(`select creator_id from public.payments_customers where stripe_customer_id = $1`, [customer]);
    return rows.length ? (rows[0].creator_id as string) : null;
  });
}

/**
 * A creator never holds two live subscriptions (subscriptions.ts). Settled BEFORE the event's transaction, under the
 * creator's claim (claim.ts; the plan page takes the same one, so the two never decide at the same time), with no
 * database connection or lock held while Stripe is asked: every live subscription but one is cancelled at Stripe now.
 * The claim covers the Stripe requests only and is given back at once: what they changed is written by the event's
 * transaction (settledIn), which takes the creator's lock as every payment write does.
 */
async function settleOutside(deps: WebhookDeps, creatorId: string, customer: string): Promise<{ settled: Settled; creatorId: string }> {
  const token = await claimCreator(deps.pool, deps.dbRole, creatorId, { waitMs: NOTICE_WAIT_MS });
  try {
    return { settled: await settleDuplicates(deps.stripe.within(STRIPE_WORK_MS), customer), creatorId };
  } finally {
    await releaseClaim(deps.pool, deps.dbRole, creatorId, token).catch(() => {});
  }
}

/** In the event's transaction: the cancelled copies are stored and the cancellation raised. Returns the ids cancelled. */
async function settledIn(tx: Tx, ctx: Ctx, s: { settled: Settled; creatorId: string }): Promise<Set<string>> {
  for (const c of s.settled.cancelled) await storeSubscription(tx, s.creatorId, c);
  if (s.settled.cancelled.length) {
    await ctx.alert('payment_second_subscription', { creator: s.creatorId, keeper: s.settled.keeper, cancelled: s.settled.cancelled.map((c) => c.id) });
  }
  return new Set(s.settled.cancelled.map((c) => c.id));
}

/** Stores the copy unless a later-fetched copy is stored already; then sets creators.has_active_plan from all of them. */
async function storeSubscription(tx: Tx, creatorId: string, s: SubscriptionCopy): Promise<void> {
  await tx.query(
    `insert into public.payments_subscriptions
       (stripe_subscription_id, creator_id, stripe_customer_id, status, price_id, current_period_end, cancel_at_period_end, canceled_at, fetched_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (stripe_subscription_id) do update set
       status = excluded.status, price_id = excluded.price_id, current_period_end = excluded.current_period_end,
       cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at, fetched_at = excluded.fetched_at
     where public.payments_subscriptions.fetched_at < excluded.fetched_at`,
    [s.id, creatorId, s.customer, s.status, s.priceId, s.currentPeriodEnd, s.cancelAtPeriodEnd, s.canceledAt, s.fetchedAt],
  );
  await refreshActivePlan(tx, creatorId);
}

/** creators.has_active_plan (the existing column REQ-MON-08's webhook was to set) from the stored subscriptions. */
async function refreshActivePlan(tx: Tx, creatorId: string): Promise<void> {
  await tx.query(
    `update public.creators set has_active_plan =
       exists (select 1 from public.payments_subscriptions where creator_id = $1 and status = any($2::text[]))
     where id = $1`,
    [creatorId, ACTIVE_STATUSES],
  );
}

async function otherActiveSubscriptions(tx: Tx, creatorId: string, except: string | null): Promise<string[]> {
  const { rows } = await tx.query(
    `select stripe_subscription_id from public.payments_subscriptions
      where creator_id = $1 and status = any($2::text[]) and stripe_subscription_id is distinct from $3`,
    [creatorId, ACTIVE_STATUSES, except],
  );
  return rows.map((r) => r.stripe_subscription_id as string);
}

async function grantOf(tx: Tx, sourceId: string): Promise<{ kind: string; creatorId: string; creditEntryId: number } | null> {
  const { rows } = await tx.query(`select kind, creator_id, credit_entry_id from public.payments_grants where source_id = $1`, [sourceId]);
  return rows.length ? { kind: rows[0].kind, creatorId: rows[0].creator_id, creditEntryId: Number(rows[0].credit_entry_id) } : null;
}

// ---------------------------------------------------------------------------------------------
// What each event type does. Each `prepare` fetches (outside the transaction) and returns what to write.
// ---------------------------------------------------------------------------------------------

/** What to do when Stripe answers 404 for the object a notice names (see notFoundAnswer). */
type Gone = (detail: Record<string, unknown>) => Apply;

/** Thrown for a 404 from Stripe while the notice is younger than STRIPE_NOT_FOUND_RETRY_MINUTES: answered 500. */
export class StripeNotFoundYet extends Error {
  constructor(message: string) { super(message); this.name = 'StripeNotFoundYet'; }
}

/** STRIPE_NOT_FOUND_RETRY_MINUTES: default 60 (a placeholder: Stripe's own lag is seconds; its retries last hours). */
export function readNotFoundRetryMinutes(env: Env): number {
  const v = env.STRIPE_NOT_FOUND_RETRY_MINUTES;
  if (v === undefined || v.trim() === '') return 60;
  if (!/^\d+$/.test(v.trim()) || !Number.isSafeInteger(Number(v.trim()))) throw new PaymentsError('STRIPE_NOT_FOUND_RETRY_MINUTES must be a whole number of minutes', 'config');
  return Number(v.trim());
}

/**
 * R-20 of docs/DECISIONS-REVIEW.md: Stripe answered 404 for the object this notice names. The notice's own account and
 * mode were checked already (no Connect `account`, not live mode), and its signature is Stripe's, so the object was
 * made in our account: a 404 soon after is taken as a moment of lag at Stripe, not an answer. Until the event is
 * STRIPE_NOT_FOUND_RETRY_MINUTES old it is answered 500 and nothing is recorded, so Stripe delivers it again ("for up to
 * three days with an exponential back off in live mode"; "three times over the course of a few hours" in a sandbox:
 * docs.stripe.com/webhooks, "Automatic retries", read 2026-12-05; any non-2xx, a timeout or no connection is a failed
 * delivery: "Fix HTTP status codes"). After that the object does not exist for our account: recorded and raised
 * (payment_unknown_object). An event without `created` is judged as old. Any other failure from Stripe (5xx, 429, no
 * answer) was already thrown, so it too is a 500 with nothing recorded.
 */
function notFoundAnswer(event: StripeEvent, env: Env, nowSeconds: number): Gone {
  const minutes = readNotFoundRetryMinutes(env);
  return (detail) => {
    const created: unknown = event.created;
    if (typeof created === 'number' && nowSeconds - created < minutes * 60) {
      throw new StripeNotFoundYet(`Stripe has no ${Object.keys(detail).join('/')} ${Object.values(detail).join('/')} yet; event ${event.id} is ${nowSeconds - created} s old: deliver again`);
    }
    return alertOnly('payment_unknown_object', null, detail);
  };
}

async function prepare(deps: WebhookDeps, event: StripeEvent, env: Env): Promise<Apply> {
  const id = event.data.object.id;
  const gone = notFoundAnswer(event, env, Math.floor(Date.now() / 1000));
  switch (event.type) {
    case 'invoice.paid':
      return prepareInvoicePaid(deps, id, env, gone);
    case 'invoice.payment_failed':
      return prepareInvoiceFailed(deps, id, gone);
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return prepareCheckoutCompleted(deps, id, gone);
    case 'checkout.session.async_payment_failed':
      return prepareCheckoutFailed(deps, id);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return prepareSubscription(deps, id, event.type, gone);
    case 'charge.refunded':
      return prepareRefund(deps, id, gone);
    case 'charge.dispute.created':
      return prepareDispute(deps, id, gone);
    default:
      return async () => ({ outcome: 'ignored', creatorId: null, detail: {} });
  }
}

const alertOnly = (kind: string, creatorId: string | null, detail: Record<string, unknown>): Apply => async (_tx, ctx) => {
  await ctx.alert(kind, { creator: creatorId, ...detail });
  return { outcome: 'alerted', creatorId, detail: { reason: kind, ...detail } };
};

const GRANTING_REASONS = new Set(['subscription_create', 'subscription_cycle']);
/** REQ-MON-16: an upgrade's invoice (the item's price changed with the billing cycle reset now: lib/payments/change.ts). */
const UPGRADE_REASON = 'subscription_update';

/** Stripe statuses of a subscription whose plan has ended (decision 102). `unpaid`: lapsed after Stripe's retries. */
export const ENDED_STATUSES = ['canceled', 'incomplete_expired', 'unpaid'] as const;
/** A plan of the creator that still runs: an ended subscription beside one of these is not the end of their plan. */
const CONTINUING_STATUSES = ['active', 'trialing', 'past_due'] as const;

const hasEnded = (sub: SubscriptionCopy | null): sub is SubscriptionCopy =>
  sub !== null && (ENDED_STATUSES as readonly string[]).includes(sub.status) && !sub.cancelledAsDuplicate;

/** Before the event's transaction: does Stripe hold another subscription of the customer that still runs? */
async function otherPlanRunsAtStripe(deps: WebhookDeps, sub: SubscriptionCopy): Promise<boolean> {
  const all = await listSubscriptions(deps.stripe.within(STRIPE_WORK_MS), sub.customer);
  return all.some((s) => s.id !== sub.id && (CONTINUING_STATUSES as readonly string[]).includes(s.status));
}

/**
 * In the event's transaction (the creator's lock held): the plan of `sub` has ended; unless another plan of the creator
 * runs (at Stripe, read before; or as stored), its plan credits are trimmed once to its plan's planEndKeepCredits
 * (decision 112; lib/credits endPlan). Returns what was done, for the alert and the event's record.
 */
async function endPlanIn(tx: Tx, ctx: Ctx, creatorId: string, sub: SubscriptionCopy, runsAtStripe: boolean): Promise<Record<string, unknown>> {
  const stored = await tx.query(
    `select 1 from public.payments_subscriptions where creator_id = $1 and status = any($2::text[]) and stripe_subscription_id <> $3 limit 1`,
    [creatorId, CONTINUING_STATUSES, sub.id],
  );
  if (runsAtStripe || stored.rows.length) return { trimmed: false, why: 'another plan of the creator continues' };
  const plan = planOfPrice(readPlans(ctx.env), sub.priceId);
  if (!plan) {
    await ctx.alert('payment_plan_end_unknown_price', { creator: creatorId, subscription: sub.id, price: sub.priceId });
    return { trimmed: false, why: 'the ended plan\'s price is not in the plans setting: nothing trimmed, raised' };
  }
  const r = await endPlan(tx, { creatorId, keepCredits: plan.planEndKeepCredits }, { env: ctx.env });
  return { trimmed: !r.duplicate && r.month !== null, plan: plan.key, month: r.month, keepCredits: plan.planEndKeepCredits, expiredMicroCredits: r.duplicate ? 0 : (r.turn?.expiredMicroCredits ?? 0), already: r.duplicate };
}

async function prepareInvoicePaid(deps: WebhookDeps, invoiceId: string, env: Env, gone: Gone): Promise<Apply> {
  const plans = readPlans(env);
  const inv = await deps.stripe.retrieve(`/v1/invoices/${encodeURIComponent(invoiceId)}`);
  if (!inv) return gone({ invoice: invoiceId });
  const customer = idOf(inv.customer);
  const creatorId = await creatorOfCustomer(deps, customer);
  if (!creatorId) return alertOnly('payment_unknown_customer', null, { invoice: inv.id, customer });
  if (inv.status !== 'paid') return alertOnly('payment_invoice_not_paid', creatorId, { invoice: inv.id, status: inv.status });
  const subscriptionId = invoiceSubscription(inv);
  if (!subscriptionId) return alertOnly('payment_unexpected_invoice', creatorId, { invoice: inv.id, why: 'not a subscription invoice' });
  const upgrade = inv.billing_reason === UPGRADE_REASON;
  if (!GRANTING_REASONS.has(String(inv.billing_reason)) && !upgrade) {
    return alertOnly('payment_unexpected_invoice', creatorId, { invoice: inv.id, why: `billing_reason ${String(inv.billing_reason)}` });
  }
  const lines: any[] = Array.isArray(inv.lines?.data) ? inv.lines.data : [];
  const plan = lines.length === 1 ? planOfPrice(plans, linePrice(lines[0])) : null;
  if (inv.lines?.has_more === true || lines.length !== 1 || !plan) {
    return alertOnly('payment_unknown_price', creatorId, { invoice: inv.id, prices: lines.map(linePrice), why: 'not exactly one line, of a plan\'s price' });
  }
  const line = lines[0];
  const quantity = Number(line.quantity ?? 1);
  if (inv.currency !== plan.currency || inv.amount_paid !== plan.amountCents || quantity !== 1) {
    return alertOnly('payment_amount_mismatch', creatorId, {
      invoice: inv.id, paid: inv.amount_paid, currency: inv.currency, quantity, expected: plan.amountCents, expectedCurrency: plan.currency,
    });
  }
  const start = line.period?.start;
  if (typeof start !== 'number') return alertOnly('payment_unexpected_invoice', creatorId, { invoice: inv.id, why: 'no line period' });
  const billingMonth = utcMonth(start);
  const sub = await fetchSubscription(deps.stripe, subscriptionId);
  const settle = await settleOutside(deps, creatorId, customer as string);
  // Decision 117: the paid invoice of a subscription we cancelled as a second one. Its payment is returned through
  // Stripe only when it is certain which is the duplicate (duplicateRefund); decided and done here, before the event's
  // transaction, which records what was done.
  const cancelledDup = settle.settled.cancelled.find((c) => c.id === subscriptionId) ?? (sub?.id === subscriptionId && sub.cancelledAsDuplicate ? sub : null);
  const dupOutcome = cancelledDup ? await duplicateRefund(deps, inv, cancelledDup, customer as string, plans) : null;
  // The subscription has already ended (this notice arrives after the end's): granted, then trimmed (decision 102).
  const endedSub = sub && sub.customer === customer && hasEnded(sub) ? sub : null;
  const runsAtStripe = endedSub ? await otherPlanRunsAtStripe(deps, endedSub) : false;

  return async (tx, ctx) => {
    await lockCreator(tx, creatorId);
    if (sub && sub.customer === customer) await storeSubscription(tx, creatorId, sub);
    const detail = { invoice: inv.id, subscription: subscriptionId, billingMonth };
    const cancelledNow = await settledIn(tx, ctx, settle);
    // The paid invoice of a second subscription (cancelled now, or earlier by us): nothing granted; the creator was
    // charged, so it is raised for a refund by hand (DECISIONS-PENDING 92: no automatic refund for the pilot).
    if (cancelledNow.has(subscriptionId) || (sub?.id === subscriptionId && sub.cancelledAsDuplicate) || dupOutcome) {
      const d = dupOutcome ?? { refunded: false, refund: null, keeper: null, already: false, notRefunded: 'the cancelled subscription could not be read' };
      const kind = d.refunded ? 'payment_duplicate_refunded' as const : 'payment_duplicate_subscription_paid' as const;
      await ctx.alert(kind, { // alert kinds: 'payment_duplicate_refunded' | 'payment_duplicate_subscription_paid'
        creator: creatorId, ...detail, paid: inv.amount_paid, currency: inv.currency, keeper: d.keeper, refund: d.refund,
        ...(d.refunded ? { already: d.already } : { notRefunded: d.notRefunded }),
      });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: kind, refund: d.refund } };
    }
    const done = await grantOf(tx, inv.id);
    if (done) return { outcome: 'duplicate_payment', creatorId, detail: { ...detail, creditEntryId: done.creditEntryId } };
    const others = await otherActiveSubscriptions(tx, creatorId, subscriptionId);
    if (others.length) await ctx.alert('payment_second_subscription', { creator: creatorId, ...detail, others });
    // A month already started (a second subscription, or a new subscription in the month a cancelled one was paid
    // for): the payment is not turned into a second grant of the month; the team decides (a refund by hand). Not for an
    // upgrade: it starts a billing month of its own within the calendar month already granted (REQ-MON-16).
    const started = upgrade ? { rows: [] } : await tx.query(
      `select 1 from public.credit_entries where creator_id = $1 and kind = 'plan_grant' and billing_month = $2`,
      [creatorId, billingMonth],
    );
    if (started.rows.length) {
      await ctx.alert('payment_month_already_started', { creator: creatorId, ...detail });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: 'payment_month_already_started' } };
    }
    // An invoice for a month before one already started (a notice resent long after): startBillingMonth would turn
    // the month before it now, trimming the current month's credits. Raised for the team instead.
    const later = await tx.query(
      `select billing_month from public.credit_entries where creator_id = $1 and kind = 'plan_grant' and billing_month > $2 order by billing_month desc limit 1`,
      [creatorId, billingMonth],
    );
    if (later.rows.length) {
      await ctx.alert('payment_late_invoice', { creator: creatorId, ...detail, laterMonth: later.rows[0].billing_month });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: 'payment_late_invoice' } };
    }
    // REQ-MON-16, an upgrade: paid in full, a new billing month from the change; the new plan's monthly credits are
    // ADDED to what the creator holds, with no trim (lib/credits grantPlanChange), keyed by the invoice. The next
    // regular month's turn trims them like any plan credits.
    if (upgrade) {
      const w = await grantPlanChange(tx, { creatorId, monthlyCredits: plan.monthlyCredits, sourceKey: inv.id });
      await tx.query(
        `insert into public.payments_grants (kind, creator_id, source_id, event_id, credit_entry_id, price_id) values ('plan_change', $1, $2, $3, $4, $5)`,
        [creatorId, inv.id, ctx.event.id, w.entry.id, plan.priceId],
      );
      const planEnd = endedSub ? await endPlanIn(tx, ctx, creatorId, endedSub, runsAtStripe) : null;
      return { outcome: 'granted', creatorId, detail: { ...detail, plan: plan.key, upgrade: true, creditEntryId: w.entry.id, ...(planEnd ? { planEnd } : {}) } };
    }
    const r = await startBillingMonth(
      tx,
      { creatorId, billingMonth, hasPaidPlan: true, monthlyCredits: plan.monthlyCredits, capCredits: plan.rolloverCapCredits },
      { env: ctx.env },
    );
    if (r.duplicate) {
      await ctx.alert('payment_month_already_started', { creator: creatorId, ...detail });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: 'payment_month_already_started' } };
    }
    await tx.query(
      `insert into public.payments_grants (kind, creator_id, source_id, event_id, billing_month, credit_entry_id, price_id) values ('plan_month', $1, $2, $3, $4, $5, $6)`,
      [creatorId, inv.id, ctx.event.id, billingMonth, r.grant.entry.id, plan.priceId],
    );
    const planEnd = endedSub ? await endPlanIn(tx, ctx, creatorId, endedSub, runsAtStripe) : null;
    return { outcome: 'granted', creatorId, detail: { ...detail, plan: plan.key, creditEntryId: r.grant.entry.id, turned: r.turn !== null, ...(planEnd ? { planEnd } : {}) } };
  };
}

interface DupOutcome {
  refunded: boolean;
  /** Stripe's refund id, when refunded. */
  refund: string | null;
  /** The subscription kept, when known. */
  keeper: string | null;
  /** Refunded by an earlier notice for the same invoice: nothing asked of Stripe now. */
  already: boolean;
  /** Why nothing was refunded (for the person the alert goes to). */
  notRefunded: string | null;
}

/**
 * Decision 117: the paid invoice `inv` belongs to `dup`, a subscription we cancelled as a creator's second one. Its
 * payment is refunded through Stripe ONLY when it is certain that it is the duplicate: one other subscription of the
 * same customer is active, for the same plan, created BEFORE `dup`, with a paid invoice; `inv` is a paid invoice of
 * `dup` with exactly one payment. Otherwise nothing is refunded and the reason is returned for a person.
 * Idempotent: an invoice already refunded by an earlier notice (our alert says so) is not sent to Stripe again; the
 * request carries an idempotency key per invoice, and Stripe refuses to refund a charge twice ("Once entirely refunded,
 * a charge can't be refunded again. This method will raise an error when called on an already-refunded charge":
 * docs.stripe.com/api/refunds/create, read 2026-12-05). Stripe calls used: GET /v1/subscriptions (listSubscriptions),
 * GET /v1/invoices `subscription`, `status=paid` (docs.stripe.com/api/invoices/list), GET /v1/invoice_payments
 * `invoice`, whose `payment.payment_intent` names the payment (docs.stripe.com/api/invoice-payment/list), POST
 * /v1/refunds `payment_intent`, `reason=duplicate`.
 */
async function duplicateRefund(deps: WebhookDeps, inv: StripeObject, dup: SubscriptionCopy, customer: string, plans: PlanSetting[]): Promise<DupOutcome> {
  const no = (notRefunded: string, keeper: string | null = null): DupOutcome => ({ refunded: false, refund: null, keeper, already: false, notRefunded });
  const prior = await readAs(deps, (tx) => tx.query(
    `select detail from public.alerts where kind = 'payment_duplicate_refunded' and detail->>'invoice' = $1 order by id limit 1`,
    [inv.id],
  ));
  if (prior.rows.length) {
    const p = prior.rows[0].detail as Record<string, unknown>;
    return { refunded: true, refund: (p.refund as string) ?? null, keeper: (p.keeper as string) ?? null, already: true, notRefunded: null };
  }
  const stripe = deps.stripe.within(STRIPE_WORK_MS);
  const actives = (await listSubscriptions(stripe, customer)).filter((x) => x.id !== dup.id && x.status === 'active');
  if (actives.length !== 1) return no(`not exactly one other active subscription (${actives.length})`);
  const keeper = actives[0];
  const pk = planOfPrice(plans, keeper.priceId);
  const pd = planOfPrice(plans, dup.priceId);
  if (!pk || !pd || pk.key !== pd.key) return no('a different plan from the one kept (a change of plan, not built)', keeper.id);
  if (!(keeper.created < dup.created)) return no('the cancelled subscription is not newer than the one kept: which is the duplicate is not certain', keeper.id);
  const paid = await stripe.request('GET', '/v1/invoices', { subscription: keeper.id, status: 'paid', limit: 1 });
  if (!Array.isArray(paid.data) || paid.data.length === 0) return no('the subscription kept has no paid invoice (not paid)', keeper.id);
  if (inv.status !== 'paid' || invoiceSubscription(inv) !== dup.id || !(Number(inv.amount_paid) > 0)) return no('the invoice is not a paid invoice of the cancelled subscription', keeper.id);
  const pays = await stripe.request('GET', '/v1/invoice_payments', { invoice: inv.id, status: 'paid', limit: 10 });
  const intents = (Array.isArray(pays.data) ? pays.data : []).filter((x: any) => x?.payment?.type === 'payment_intent' && typeof x.payment.payment_intent === 'string');
  if (intents.length !== 1 || pays.has_more === true) return no(`not exactly one payment on the invoice (${intents.length})`, keeper.id);
  let refund: StripeObject;
  try {
    refund = await stripe.request(
      'POST', '/v1/refunds',
      { payment_intent: intents[0].payment.payment_intent, reason: 'duplicate', metadata: { invoice: inv.id, subscription: dup.id, kept: keeper.id } },
      { idempotencyKey: `viralfarm-duplicate-refund-${inv.id}` },
    );
  } catch (e) {
    return no(`the refund request failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`, keeper.id);
  }
  if (refund.status !== 'succeeded' && refund.status !== 'pending') return no(`the refund request failed: Stripe answered status ${String(refund.status)}`, keeper.id);
  return { refunded: true, refund: refund.id, keeper: keeper.id, already: false, notRefunded: null };
}

async function prepareInvoiceFailed(deps: WebhookDeps, invoiceId: string, gone: Gone): Promise<Apply> {
  const inv = await deps.stripe.retrieve(`/v1/invoices/${encodeURIComponent(invoiceId)}`);
  if (!inv) return gone({ invoice: invoiceId });
  const customer = idOf(inv.customer);
  const creatorId = await creatorOfCustomer(deps, customer);
  if (!creatorId) return alertOnly('payment_unknown_customer', null, { invoice: inv.id, customer });
  const sub = await fetchSubscription(deps.stripe, invoiceSubscription(inv));
  const kind = inv.billing_reason === 'subscription_create' ? 'payment_first_payment_failed' : 'payment_renewal_failed';
  return async (tx, ctx) => {
    await lockCreator(tx, creatorId);
    if (sub && sub.customer === customer) await storeSubscription(tx, creatorId, sub);
    await ctx.alert(kind, { creator: creatorId, invoice: inv.id, subscription: sub?.id ?? null, status: sub?.status ?? null, attempt: inv.attempt_count ?? null });
    return { outcome: 'alerted', creatorId, detail: { invoice: inv.id, reason: kind } };
  };
}

interface CheckoutRecord {
  creatorId: string;
  customer: string;
  kind: 'plan' | 'pack';
  priceId: string;
  amountCents: number;
  currency: string;
  credits: number | null;
  hadPaidPlan: boolean;
}

async function checkoutRecord(deps: WebhookDeps, sessionId: string): Promise<CheckoutRecord | null> {
  const { rows } = await readAs(deps, (tx) => tx.query(`select * from public.payments_checkouts where stripe_session_id = $1`, [sessionId]));
  if (!rows.length) return null;
  const r = rows[0];
  return {
    creatorId: r.creator_id, customer: r.stripe_customer_id, kind: r.kind, priceId: r.price_id, amountCents: Number(r.amount_cents),
    currency: r.currency, credits: r.credits === null ? null : Number(r.credits), hadPaidPlan: r.had_paid_plan,
  };
}

async function prepareCheckoutCompleted(deps: WebhookDeps, sessionId: string, gone: Gone): Promise<Apply> {
  const s = await deps.stripe.retrieve(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { expand: ['line_items'] });
  if (!s) return gone({ session: sessionId });
  const rec = await checkoutRecord(deps, s.id);
  if (!rec) return alertOnly('payment_unknown_checkout', await creatorOfCustomer(deps, idOf(s.customer)), { session: s.id });
  if (idOf(s.customer) !== rec.customer || s.client_reference_id !== rec.creatorId) {
    return alertOnly('payment_checkout_mismatch', rec.creatorId, { session: s.id, why: 'customer or reference differs from the page we opened' });
  }
  if (rec.kind === 'plan') {
    if (s.mode !== 'subscription') return alertOnly('payment_checkout_mismatch', rec.creatorId, { session: s.id, why: `mode ${String(s.mode)}` });
    // The plan's credits come with its paid invoice (invoice.paid); here only the subscription's state is recorded.
    const sub = await fetchSubscription(deps.stripe, idOf(s.subscription));
    const settle = await settleOutside(deps, rec.creatorId, rec.customer);
    return async (tx, ctx) => {
      await lockCreator(tx, rec.creatorId);
      if (sub && sub.customer === rec.customer) await storeSubscription(tx, rec.creatorId, sub);
      await settledIn(tx, ctx, settle);
      const detail = { session: s.id, subscription: sub?.id ?? null, status: sub?.status ?? null };
      return { outcome: ctx.alerts.length ? 'alerted' : 'recorded', creatorId: rec.creatorId, detail };
    };
  }
  // A pack.
  if (s.mode !== 'payment') return alertOnly('payment_checkout_mismatch', rec.creatorId, { session: s.id, why: `mode ${String(s.mode)}` });
  if (s.payment_status === 'unpaid') {
    // A delayed payment method: checkout.session.async_payment_succeeded (or a later delivery of this) grants it.
    return async () => ({ outcome: 'awaiting_payment', creatorId: rec.creatorId, detail: { session: s.id } });
  }
  if (s.payment_status !== 'paid') return alertOnly('payment_amount_mismatch', rec.creatorId, { session: s.id, paymentStatus: s.payment_status });
  const items: any[] = Array.isArray(s.line_items?.data) ? s.line_items.data : [];
  const price = items.length === 1 ? idOf(items[0].price) : null;
  if (s.line_items?.has_more === true || items.length !== 1 || price !== rec.priceId || Number(items[0].quantity) !== 1) {
    return alertOnly('payment_unknown_price', rec.creatorId, { session: s.id, prices: items.map((i) => idOf(i.price)), expected: rec.priceId });
  }
  if (s.amount_total !== rec.amountCents || s.currency !== rec.currency) {
    return alertOnly('payment_amount_mismatch', rec.creatorId, { session: s.id, paid: s.amount_total, currency: s.currency, expected: rec.amountCents, expectedCurrency: rec.currency });
  }
  const paymentId = idOf(s.payment_intent);
  if (!paymentId || !paymentId.startsWith('pi_')) return alertOnly('payment_unexpected_checkout', rec.creatorId, { session: s.id, why: 'no payment id' });
  const credits = rec.credits as number;

  return async (tx, ctx) => {
    await lockCreator(tx, rec.creatorId);
    const detail = { session: s.id, payment: paymentId, credits };
    const done = await grantOf(tx, paymentId);
    if (done) return { outcome: 'duplicate_payment', creatorId: rec.creatorId, detail: { ...detail, creditEntryId: done.creditEntryId } };
    const { rows } = await tx.query(`select exists (select 1 from public.payments_subscriptions where creator_id = $1 and status = any($2::text[])) as a`, [rec.creatorId, ACTIVE_STATUSES]);
    // The plan was checked when the page was opened; a payment taken since is honoured even if the plan lapsed meanwhile.
    const hasPaidPlan = rec.hadPaidPlan || rows[0].a === true;
    const r = await purchaseCredits(
      tx,
      { creatorId: rec.creatorId, microCredits: credits * MICRO_CREDITS_PER_CREDIT, hasPaidPlan, verified: true, idempotencyKey: `stripe_payment:${paymentId}` },
      { env: ctx.env },
    );
    if (!r.ok) {
      await ctx.alert('payment_pack_without_plan', { creator: rec.creatorId, ...detail });
      return { outcome: 'alerted', creatorId: rec.creatorId, detail: { ...detail, reason: 'payment_pack_without_plan' } };
    }
    await tx.query(
      `insert into public.payments_grants (kind, creator_id, source_id, event_id, credit_entry_id) values ('pack', $1, $2, $3, $4)`,
      [rec.creatorId, paymentId, ctx.event.id, r.entry.id],
    );
    return { outcome: 'granted', creatorId: rec.creatorId, detail: { ...detail, creditEntryId: r.entry.id } };
  };
}

async function prepareCheckoutFailed(deps: WebhookDeps, sessionId: string): Promise<Apply> {
  const rec = await checkoutRecord(deps, sessionId);
  return alertOnly('payment_async_failed', rec?.creatorId ?? null, { session: sessionId });
}

async function prepareSubscription(deps: WebhookDeps, subscriptionId: string, type: string, gone: Gone): Promise<Apply> {
  const sub = await fetchSubscription(deps.stripe, subscriptionId);
  if (!sub) return gone({ subscription: subscriptionId });
  const creatorId = await creatorOfCustomer(deps, sub.customer);
  if (!creatorId) return alertOnly('payment_unknown_customer', null, { subscription: sub.id, customer: sub.customer });
  const settle = isLive(sub.status) ? await settleOutside(deps, creatorId, sub.customer) : null;
  const ended = hasEnded(sub);
  const runsAtStripe = ended ? await otherPlanRunsAtStripe(deps, sub) : false;
  return async (tx, ctx) => {
    await lockCreator(tx, creatorId);
    await storeSubscription(tx, creatorId, sub);
    if (settle) await settledIn(tx, ctx, settle);
    const detail: Record<string, unknown> = { subscription: sub.id, status: sub.status };
    // Decisions 102, 112: the plan's end trims its plan credits once to what the plan keeps (idempotent; nothing when another plan runs).
    if (ended) detail.planEnd = await endPlanIn(tx, ctx, creatorId, sub, runsAtStripe);
    if (type === 'customer.subscription.deleted' || sub.status === 'canceled') {
      await ctx.alert('payment_subscription_cancelled', { creator: creatorId, ...detail });
    } else if (sub.status === 'unpaid') {
      await ctx.alert('payment_plan_lapsed_unpaid', { creator: creatorId, ...detail });
    } else if ((ACTIVE_STATUSES as readonly string[]).includes(sub.status)) {
      const others = await otherActiveSubscriptions(tx, creatorId, sub.id);
      if (others.length) await ctx.alert('payment_second_subscription', { creator: creatorId, ...detail, others });
    }
    return { outcome: ctx.alerts.length ? 'alerted' : 'recorded', creatorId, detail };
  };
}

async function grantForPayment(deps: WebhookDeps, paymentId: string | null): Promise<{ kind: string; creatorId: string; creditEntryId: number } | null> {
  if (!paymentId) return null;
  const { rows } = await readAs(deps, (tx) => tx.query(`select kind, creator_id, credit_entry_id from public.payments_grants where source_id = $1`, [paymentId]));
  return rows.length ? { kind: rows[0].kind, creatorId: rows[0].creator_id, creditEntryId: Number(rows[0].credit_entry_id) } : null;
}

async function prepareRefund(deps: WebhookDeps, chargeId: string, gone: Gone): Promise<Apply> {
  const ch = await deps.stripe.retrieve(`/v1/charges/${encodeURIComponent(chargeId)}`);
  if (!ch) return gone({ charge: chargeId });
  const paymentId = idOf(ch.payment_intent);
  const creatorId = await creatorOfCustomer(deps, idOf(ch.customer));
  const grant = await grantForPayment(deps, paymentId);
  // Credits already granted are NOT taken back: the owner decides (raised with what was granted, if we know it).
  return alertOnly('payment_refunded', creatorId ?? grant?.creatorId ?? null, {
    charge: ch.id, payment: paymentId, amountRefunded: ch.amount_refunded ?? null, currency: ch.currency ?? null,
    grantedPack: grant ? { creditEntryId: grant.creditEntryId } : null,
  });
}

async function prepareDispute(deps: WebhookDeps, disputeId: string, gone: Gone): Promise<Apply> {
  const d = await deps.stripe.retrieve(`/v1/disputes/${encodeURIComponent(disputeId)}`);
  if (!d) return gone({ dispute: disputeId });
  const chargeId = idOf(d.charge);
  const ch = chargeId ? await deps.stripe.retrieve(`/v1/charges/${encodeURIComponent(chargeId)}`) : null;
  const paymentId = idOf(d.payment_intent) ?? idOf(ch?.payment_intent);
  const creatorId = await creatorOfCustomer(deps, idOf(ch?.customer));
  const grant = await grantForPayment(deps, paymentId);
  return alertOnly('payment_disputed', creatorId ?? grant?.creatorId ?? null, {
    dispute: d.id, charge: chargeId, payment: paymentId, amount: d.amount ?? null, currency: d.currency ?? null, reason: d.reason ?? null,
    grantedPack: grant ? { creditEntryId: grant.creditEntryId } : null,
  });
}
