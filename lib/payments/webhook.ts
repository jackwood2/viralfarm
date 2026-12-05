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
// What a payment grants is decided from our own settings and records, never from the notice: a plan invoice grants
// the month's PLAN_MONTHLY_CREDITS through lib/credits' startBillingMonth, for the billing month its plan line's period
// starts in (UTC), and only if the invoice is paid, for the configured plan price, quantity one, at PLAN_PRICE_CENTS in
// PLAN_CURRENCY. A pack grants the credits recorded when WE opened its page, if the paid session matches that record's
// price, amount and currency. Anything else is recorded and raised to the team (an `alerts` row), never guessed.
//
// Refunds, disputes, failed renewals and cancellations are recorded and raised; credits already granted are NOT
// taken back (the owner decides; DECISIONS-PENDING 92: "refunds and disputes are handled by hand for the pilot").
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { purchaseCredits, startBillingMonth } from '../credits';
import { MICRO_CREDITS_PER_CREDIT } from '../credits/money';
import type { Tx } from '../credits/db';
import { readPlan, readWebhookSecret, type Env } from './config';
import { SignatureError } from './errors';
import { ACTIVE_STATUSES } from './plan';
import { checkRoleName, lockCreator, withRole } from './role';
import { verifyStripeSignature } from './signature';
import type { StripeClient, StripeObject } from './stripe';
import { fetchSubscription, isLive, settleDuplicates, type Settled, type SubscriptionCopy } from './subscriptions';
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

async function prepare(deps: WebhookDeps, event: StripeEvent, env: Env): Promise<Apply> {
  const id = event.data.object.id;
  switch (event.type) {
    case 'invoice.paid':
      return prepareInvoicePaid(deps, id, env);
    case 'invoice.payment_failed':
      return prepareInvoiceFailed(deps, id);
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return prepareCheckoutCompleted(deps, id);
    case 'checkout.session.async_payment_failed':
      return prepareCheckoutFailed(deps, id);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return prepareSubscription(deps, id, event.type);
    case 'charge.refunded':
      return prepareRefund(deps, id);
    case 'charge.dispute.created':
      return prepareDispute(deps, id);
    default:
      return async () => ({ outcome: 'ignored', creatorId: null, detail: {} });
  }
}

const alertOnly = (kind: string, creatorId: string | null, detail: Record<string, unknown>): Apply => async (_tx, ctx) => {
  await ctx.alert(kind, { creator: creatorId, ...detail });
  return { outcome: 'alerted', creatorId, detail: { reason: kind, ...detail } };
};

const GRANTING_REASONS = new Set(['subscription_create', 'subscription_cycle']);

async function prepareInvoicePaid(deps: WebhookDeps, invoiceId: string, env: Env): Promise<Apply> {
  const plan = readPlan(env);
  const inv = await deps.stripe.retrieve(`/v1/invoices/${encodeURIComponent(invoiceId)}`);
  if (!inv) return alertOnly('payment_unknown_object', null, { invoice: invoiceId });
  const customer = idOf(inv.customer);
  const creatorId = await creatorOfCustomer(deps, customer);
  if (!creatorId) return alertOnly('payment_unknown_customer', null, { invoice: inv.id, customer });
  if (inv.status !== 'paid') return alertOnly('payment_invoice_not_paid', creatorId, { invoice: inv.id, status: inv.status });
  const subscriptionId = invoiceSubscription(inv);
  if (!subscriptionId) return alertOnly('payment_unexpected_invoice', creatorId, { invoice: inv.id, why: 'not a subscription invoice' });
  if (!GRANTING_REASONS.has(String(inv.billing_reason))) {
    return alertOnly('payment_unexpected_invoice', creatorId, { invoice: inv.id, why: `billing_reason ${String(inv.billing_reason)}` });
  }
  const lines: any[] = Array.isArray(inv.lines?.data) ? inv.lines.data : [];
  const planLines = lines.filter((l) => linePrice(l) === plan.priceId);
  if (inv.lines?.has_more === true || lines.length !== 1 || planLines.length !== 1) {
    return alertOnly('payment_unknown_price', creatorId, { invoice: inv.id, prices: lines.map(linePrice), why: 'not exactly one line, of the plan price' });
  }
  const line = planLines[0];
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

  return async (tx, ctx) => {
    await lockCreator(tx, creatorId);
    if (sub && sub.customer === customer) await storeSubscription(tx, creatorId, sub);
    const detail = { invoice: inv.id, subscription: subscriptionId, billingMonth };
    const cancelledNow = await settledIn(tx, ctx, settle);
    // The paid invoice of a second subscription (cancelled now, or earlier by us): nothing granted; the creator was
    // charged, so it is raised for a refund by hand (DECISIONS-PENDING 92: no automatic refund for the pilot).
    if (cancelledNow.has(subscriptionId) || (sub?.id === subscriptionId && sub.cancelledAsDuplicate)) {
      await ctx.alert('payment_duplicate_subscription_paid', { creator: creatorId, ...detail, paid: inv.amount_paid, currency: inv.currency });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: 'payment_duplicate_subscription_paid' } };
    }
    const done = await grantOf(tx, inv.id);
    if (done) return { outcome: 'duplicate_payment', creatorId, detail: { ...detail, creditEntryId: done.creditEntryId } };
    const others = await otherActiveSubscriptions(tx, creatorId, subscriptionId);
    if (others.length) await ctx.alert('payment_second_subscription', { creator: creatorId, ...detail, others });
    // A month already started (a second subscription, or a new subscription in the month a cancelled one was paid
    // for): the payment is not turned into a second grant of the month; the team decides (a refund by hand).
    const started = await tx.query(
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
    const r = await startBillingMonth(tx, { creatorId, billingMonth, hasPaidPlan: true }, { env: ctx.env });
    if (r.duplicate) {
      await ctx.alert('payment_month_already_started', { creator: creatorId, ...detail });
      return { outcome: 'alerted', creatorId, detail: { ...detail, reason: 'payment_month_already_started' } };
    }
    await tx.query(
      `insert into public.payments_grants (kind, creator_id, source_id, event_id, billing_month, credit_entry_id) values ('plan_month', $1, $2, $3, $4, $5)`,
      [creatorId, inv.id, ctx.event.id, billingMonth, r.grant.entry.id],
    );
    return { outcome: 'granted', creatorId, detail: { ...detail, creditEntryId: r.grant.entry.id, turned: r.turn !== null } };
  };
}

async function prepareInvoiceFailed(deps: WebhookDeps, invoiceId: string): Promise<Apply> {
  const inv = await deps.stripe.retrieve(`/v1/invoices/${encodeURIComponent(invoiceId)}`);
  if (!inv) return alertOnly('payment_unknown_object', null, { invoice: invoiceId });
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

async function prepareCheckoutCompleted(deps: WebhookDeps, sessionId: string): Promise<Apply> {
  const s = await deps.stripe.retrieve(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { expand: ['line_items'] });
  if (!s) return alertOnly('payment_unknown_object', null, { session: sessionId });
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

async function prepareSubscription(deps: WebhookDeps, subscriptionId: string, type: string): Promise<Apply> {
  const sub = await fetchSubscription(deps.stripe, subscriptionId);
  if (!sub) return alertOnly('payment_unknown_object', null, { subscription: subscriptionId });
  const creatorId = await creatorOfCustomer(deps, sub.customer);
  if (!creatorId) return alertOnly('payment_unknown_customer', null, { subscription: sub.id, customer: sub.customer });
  const settle = isLive(sub.status) ? await settleOutside(deps, creatorId, sub.customer) : null;
  return async (tx, ctx) => {
    await lockCreator(tx, creatorId);
    await storeSubscription(tx, creatorId, sub);
    if (settle) await settledIn(tx, ctx, settle);
    const detail = { subscription: sub.id, status: sub.status };
    if (type === 'customer.subscription.deleted' || sub.status === 'canceled') {
      await ctx.alert('payment_subscription_cancelled', { creator: creatorId, ...detail });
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

async function prepareRefund(deps: WebhookDeps, chargeId: string): Promise<Apply> {
  const ch = await deps.stripe.retrieve(`/v1/charges/${encodeURIComponent(chargeId)}`);
  if (!ch) return alertOnly('payment_unknown_object', null, { charge: chargeId });
  const paymentId = idOf(ch.payment_intent);
  const creatorId = await creatorOfCustomer(deps, idOf(ch.customer));
  const grant = await grantForPayment(deps, paymentId);
  // Credits already granted are NOT taken back: the owner decides (raised with what was granted, if we know it).
  return alertOnly('payment_refunded', creatorId ?? grant?.creatorId ?? null, {
    charge: ch.id, payment: paymentId, amountRefunded: ch.amount_refunded ?? null, currency: ch.currency ?? null,
    grantedPack: grant ? { creditEntryId: grant.creditEntryId } : null,
  });
}

async function prepareDispute(deps: WebhookDeps, disputeId: string): Promise<Apply> {
  const d = await deps.stripe.retrieve(`/v1/disputes/${encodeURIComponent(disputeId)}`);
  if (!d) return alertOnly('payment_unknown_object', null, { dispute: disputeId });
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
