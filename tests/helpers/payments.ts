// Harness for lib/payments' tests: a throwaway database with every migration (tests/helpers/ledger-db.ts), the Stripe
// stand-in (stripe-standin.ts), the webhook receiver mounted on a local http server, and helpers that play what Stripe
// does after a payment and deliver its signed notice.
//
// Settings: none has a product value. These are TEST values only (PLAN_PRICE_CENTS 1900 / usd mirrors REQ-MON-07's
// stated $19 so the test reads naturally; the credits come from tests/helpers/credits-db.ts' ENV).
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createLedgerTestDb, type LedgerTestDb } from './ledger-db';
import { ENV as CREDITS_ENV, newCreator } from './credits-db';
import { StripeStandIn, STANDIN_KEY } from './stripe-standin';
import { StripeClient, createStripeWebhookHandler, signStripePayload, startPlanCheckout, startPackCheckout, type PaymentsDeps, type WebhookDeps } from '../../lib/payments';

export const WHSEC = 'whsec_standinSigningSecretForTestsOnly';
export const PLAN_PRICE = 'price_plan_test';
export const PACKS = [
  { key: 'small', credits: 5_000, priceCents: 500, currency: 'usd', priceId: 'price_pack_small_test' },
  { key: 'large', credits: 25_000, priceCents: 2_000, currency: 'usd', priceId: 'price_pack_large_test' },
];

export const PAYMENTS_ENV: Record<string, string> = {
  ...CREDITS_ENV, // PLAN_MONTHLY_CREDITS 20000, ROLLOVER_CAP_CREDITS 5000, ...
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_PLAN_PRICE_ID: PLAN_PRICE,
  PLAN_PRICE_CENTS: '1900',
  PLAN_CURRENCY: 'usd',
  CREDIT_PACKS: JSON.stringify(PACKS),
  CHECKOUT_SUCCESS_URL: 'https://app.example.com/billing/done?session={CHECKOUT_SESSION_ID}',
  CHECKOUT_CANCEL_URL: 'https://app.example.com/billing/cancelled',
  PORTAL_RETURN_URL: 'https://app.example.com/billing',
};

/** A UTC instant as seconds since the epoch: `at('2027-01-15')`. */
export const at = (iso: string) => Math.floor(Date.parse(iso.length === 10 ? `${iso}T12:00:00Z` : iso) / 1000);

export interface Delivery {
  status: number;
  body: any;
}

export interface PaymentsHarness {
  t: LedgerTestDb;
  stripe: StripeStandIn;
  client: StripeClient;
  env: Record<string, string>;
  deps: PaymentsDeps;
  webhookDeps: WebhookDeps;
  webhookUrl: string;
  /** Lines the receiver logged (refusals and failures). */
  logs: string[];
  /** A new creator (no plan). */
  creator(): Promise<string>;
  /** A signed delivery of an event about `objectId`. */
  deliver(type: string, objectId: string, o?: { eventId?: string; livemode?: boolean; account?: string; secret?: string; t?: number; header?: string | null; rawBody?: string }): Promise<Delivery & { eventId: string }>;
  /** Posts a body as is, with the given headers. */
  post(body: string | Buffer, headers: Record<string, string>, method?: string): Promise<Delivery>;
  close(): Promise<void>;
}

export async function paymentsHarness(label: string, o: { env?: Record<string, string>; toleranceSeconds?: number; nowSeconds?: () => number; dbRole?: string } = {}): Promise<PaymentsHarness> {
  const t = await createLedgerTestDb(label);
  const stripe = new StripeStandIn();
  await stripe.start();
  stripe.addPrice({ id: PLAN_PRICE, unit_amount: 1900, currency: 'usd', recurring: true });
  for (const p of PACKS) stripe.addPrice({ id: p.priceId, unit_amount: p.priceCents, currency: p.currency, recurring: false });
  const client = new StripeClient({ secretKey: STANDIN_KEY, apiBase: stripe.url });
  const env = { ...PAYMENTS_ENV, ...(o.env ?? {}) };
  const deps: PaymentsDeps = { db: t.pool, stripe: client, env };
  const logs: string[] = [];
  const webhookDeps: WebhookDeps = { pool: t.pool, stripe: client, env, toleranceSeconds: o.toleranceSeconds, nowSeconds: o.nowSeconds, log: (l) => logs.push(l), dbRole: o.dbRole };
  const server = http.createServer(createStripeWebhookHandler(webhookDeps));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const webhookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stripe/webhook`;

  const post = async (body: string | Buffer, headers: Record<string, string>, method = 'POST'): Promise<Delivery> => {
    const r = await fetch(webhookUrl, { method, headers, body: method === 'GET' ? undefined : typeof body === 'string' ? body : new Uint8Array(body) });
    const text = await r.text();
    let json: any = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, body: json };
  };

  return {
    t, stripe, client, env, deps, webhookDeps, webhookUrl, logs,
    async creator() {
      return (await newCreator(t.pool)).creatorId;
    },
    async deliver(type, objectId, d = {}) {
      const eventId = d.eventId ?? `evt_${randomBytes(10).toString('hex')}`;
      const event: Record<string, unknown> = {
        id: eventId, object: 'event', type, livemode: d.livemode ?? false, created: Math.floor(Date.now() / 1000), api_version: '2026-11-18.endive',
        // Deliberately thin and partly WRONG: the receiver must fetch the object and never trust these fields.
        data: { object: { id: objectId, metadata: { credits: '999999999', creator_id: '00000000-0000-0000-0000-000000000000' }, amount_paid: 1 } },
      };
      if (d.account !== undefined) event.account = d.account;
      const body = d.rawBody ?? JSON.stringify(event);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (d.header !== null) headers['stripe-signature'] = d.header ?? signStripePayload(body, d.secret ?? WHSEC, d.t);
      return { ...(await post(body, headers)), eventId };
    },
    post,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await stripe.stop();
      await t.drop();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Flows: what a creator does on our side, then what Stripe does on its side.
// ---------------------------------------------------------------------------------------------

/** The creator opens the plan's page and pays; Stripe makes the subscription and its paid first invoice. */
export async function subscribe(h: PaymentsHarness, creatorId: string, month: string, o: { status?: string; invoiceStatus?: string } = {}) {
  const page = await startPlanCheckout(h.deps, { creatorId });
  const session = h.stripe.sessions.get(page.sessionId)!;
  const start = at(`${month}-05`);
  const end = start + 30 * 86400;
  const sub = h.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, status: o.status ?? 'active', periodStart: start, periodEnd: end });
  const inv = h.stripe.addInvoice({
    customer: session.customer, subscription: sub.id, status: o.invoiceStatus ?? 'paid', amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create',
    lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: end }],
  });
  h.stripe.completeSession(page.sessionId, { paymentStatus: 'paid', subscription: sub.id });
  return { page, session, sub, inv, customer: session.customer as string };
}

/** Stripe renews the subscription for `month`: a new paid invoice for the plan, the subscription's period moved on. */
export function renew(h: PaymentsHarness, sub: { id: string } & Record<string, any>, month: string, o: { amountPaid?: number; currency?: string; status?: string; price?: string } = {}) {
  const start = at(`${month}-05`);
  const end = start + 30 * 86400;
  const s = h.stripe.subscriptions.get(sub.id)!;
  s.items.data[0].current_period_start = start;
  s.items.data[0].current_period_end = end;
  return h.stripe.addInvoice({
    customer: sub.customer, subscription: sub.id, status: o.status ?? 'paid', amountPaid: o.amountPaid ?? 1900, currency: o.currency ?? 'usd', billingReason: 'subscription_cycle',
    lines: [{ price: o.price ?? PLAN_PRICE, periodStart: start, periodEnd: end }],
  });
}

/** The creator opens a pack's page; Stripe completes it (paid unless said otherwise). */
export async function buyPack(h: PaymentsHarness, creatorId: string, packKey: string, paymentStatus: 'paid' | 'unpaid' = 'paid') {
  const page = await startPackCheckout(h.deps, { creatorId, packKey });
  const session = h.stripe.completeSession(page.sessionId, { paymentStatus });
  return { page, session, paymentIntent: session.payment_intent as string, customer: session.customer as string };
}

export async function balanceOf(h: PaymentsHarness, creatorId: string): Promise<number> {
  const { rows } = await h.t.pool.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id = $1`, [creatorId]);
  return Number(rows[0].s);
}

export async function alertsOf(h: PaymentsHarness, kind?: string): Promise<any[]> {
  const { rows } = await h.t.pool.query(`select kind, operation_key, detail from alerts where kind like 'payment_%' ${kind ? 'and kind = $1' : ''} order by id`, kind ? [kind] : []);
  return rows;
}

export async function activePlanFlag(h: PaymentsHarness, creatorId: string): Promise<boolean> {
  const { rows } = await h.t.pool.query(`select has_active_plan from creators where id = $1`, [creatorId]);
  return rows[0].has_active_plan;
}
