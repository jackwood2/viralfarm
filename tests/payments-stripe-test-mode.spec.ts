// lib/payments against the REAL Stripe, in TEST mode only. Skipped unless STRIPE_TEST_MODE_TESTS=1.
//
//   STRIPE_TEST_MODE_TESTS=1 npx vitest run tests/payments-stripe-test-mode.spec.ts
//
// Needs STRIPE_SECRET_KEY (a sk_test_ key) in the environment or in `.env` (read here, into this file's memory only:
// it is not put in process.env, printed or written), and the local Postgres (port 54329). Stripe's test mode moves no
// money. Test customers carry no name and no email.
//
// What it does: runs tools/payments/setup-stripe.ts (idempotent); opens the plan's and a pack's hosted pages through
// lib/payments and checks the address and amounts Stripe returns; then, since a hosted page cannot be paid without a
// browser, drives the subscription by the API with a test clock (Stripe's documented way to test renewals): a
// customer on the clock with the test card pm_card_visa, a subscription (first invoice paid at once), the clock moved
// past the period's end (the renewal invoice paid). The real events Stripe made for those invoices are fetched from
// /v1/events and fed to our receiver, signed with a local test secret (Stripe signs only what it delivers to a
// registered endpoint, and none is registered for this machine): the receiver then fetches every object again from
// real Stripe. Each event is fed twice: the credits land once. Everything it made is deleted at the end (the clock
// with its customer and subscription, the other customer; the open pages are expired). The products and prices made by
// the set-up script are kept: they are the account's catalogue.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, newCreator, CREDIT } from './helpers/credits-db';
import {
  StripeClient, createStripeWebhookHandler, signStripePayload, startPlanCheckout, startPackCheckout, startPortal, planFor, DUPLICATE_MARKER,
  type StripeObject,
} from '../lib/payments';

const RUN = process.env.STRIPE_TEST_MODE_TESTS === '1';
const WHSEC = 'whsec_localTestSecretNotFromStripe';
const PACKS_IN = [{ key: 'small', credits: 5000, priceCents: 500, currency: 'usd' }];

function testKey(): string {
  let v = process.env.STRIPE_SECRET_KEY;
  if (!v && existsSync('.env')) {
    for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?STRIPE_SECRET_KEY\s*=\s*(.*)\s*$/.exec(line);
      if (m) v = m[1].replace(/^(['"])(.*)\1$/, '$2').trim();
    }
  }
  if (!v || !v.startsWith('sk_test_')) throw new Error('STRIPE_SECRET_KEY is missing or not a TEST key: this file runs only in test mode');
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const month = (epoch: number) => new Date(epoch * 1000).toISOString().slice(0, 7);

describe.skipIf(!RUN)('lib/payments against real Stripe test mode', () => {
  let stripe: StripeClient;
  let t: LedgerTestDb;
  let env: Record<string, string>;
  let server: http.Server;
  let url = '';
  const cleanup: (() => Promise<unknown>)[] = [];
  const startedAt = Math.floor(Date.now() / 1000) - 120;

  const deliver = async (event: StripeObject) => {
    const body = JSON.stringify(event);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripePayload(body, WHSEC) }, body });
    return { status: r.status, body: await r.json() };
  };

  /** Stripe's real events of `type` whose object is `objectId`, waiting for them to appear. */
  async function eventsFor(type: string, objectId: string, timeoutMs = 60_000): Promise<StripeObject[]> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const list = await stripe.request('GET', '/v1/events', { type, created: { gte: startedAt }, limit: 100 });
      const found = (list.data as StripeObject[]).filter((e) => e.data?.object?.id === objectId);
      if (found.length || Date.now() > until) return found;
      await sleep(2000);
    }
  }

  beforeAll(async () => {
    stripe = new StripeClient({ secretKey: testKey() });
    // 1. The set-up script, as an operator runs it (it reads the key from .env itself).
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tools/payments/setup-stripe.ts'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PLAN_PRICE_CENTS: '1900', PLAN_CURRENCY: 'usd', CREDIT_PACKS: JSON.stringify(PACKS_IN) },
      timeout: 120_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout + run.stderr).not.toMatch(/sk_(test|live)_/);
    const planPriceId = /STRIPE_PLAN_PRICE_ID=(price_\w+)/.exec(run.stdout)![1];
    const packs = JSON.parse(/CREDIT_PACKS='(.*)'/.exec(run.stdout)![1]);
    env = {
      ...CREDITS_ENV,
      STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_PLAN_PRICE_ID: planPriceId, PLAN_PRICE_CENTS: '1900', PLAN_CURRENCY: 'usd',
      CREDIT_PACKS: JSON.stringify(packs),
      CHECKOUT_SUCCESS_URL: 'https://app.example.com/billing/done', CHECKOUT_CANCEL_URL: 'https://app.example.com/billing/cancelled',
      PORTAL_RETURN_URL: 'https://app.example.com/billing',
    };
    t = await createLedgerTestDb('paystripe');
    server = http.createServer(createStripeWebhookHandler({ pool: t.pool, stripe, env }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stripe/webhook`;
  }, 180_000);

  afterAll(async () => {
    for (const c of cleanup.reverse()) await c().catch(() => {});
    await new Promise<void>((r) => server?.close(() => r()));
    await t?.drop();
  }, 120_000);

  it('the set-up script is idempotent: a second run makes nothing new', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tools/payments/setup-stripe.ts'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PLAN_PRICE_CENTS: '1900', PLAN_CURRENCY: 'usd', CREDIT_PACKS: JSON.stringify(PACKS_IN) },
      timeout: 120_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('everything already existed');
    expect(run.stdout).toContain(`STRIPE_PLAN_PRICE_ID=${env.STRIPE_PLAN_PRICE_ID}`);
  }, 120_000);

  it('opens the plan\'s hosted page: a checkout.stripe.com address, subscription mode, the plan price, $19.00 USD', async () => {
    const { creatorId } = await newCreator(t.pool);
    const page = await startPlanCheckout({ db: t.pool, stripe, env }, { creatorId });
    const { rows } = await t.pool.query(`select stripe_customer_id from payments_customers where creator_id = $1`, [creatorId]);
    cleanup.push(() => stripe.request('DELETE', `/v1/customers/${rows[0].stripe_customer_id}`));
    cleanup.push(() => stripe.request('POST', `/v1/checkout/sessions/${page.sessionId}/expire`));
    expect(page.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const s = await stripe.request('GET', `/v1/checkout/sessions/${page.sessionId}`, { expand: ['line_items'] });
    expect(s).toMatchObject({ mode: 'subscription', amount_total: 1900, currency: 'usd', payment_status: 'unpaid', livemode: false, client_reference_id: creatorId });
    expect(s.line_items.data).toHaveLength(1);
    expect(s.line_items.data[0]).toMatchObject({ quantity: 1, price: { id: env.STRIPE_PLAN_PRICE_ID, unit_amount: 1900, recurring: { interval: 'month' } } });
  }, 60_000);

  it('drives a subscription and one renewal with a test clock; the real events, fed twice, grant each month once; then a pack page', async () => {
    const { creatorId } = await newCreator(t.pool);
    const now = Math.floor(Date.now() / 1000);
    const clock = await stripe.request('POST', '/v1/test_helpers/test_clocks', { frozen_time: now, name: 'viralfarm payments test' });
    cleanup.push(() => stripe.request('DELETE', `/v1/test_helpers/test_clocks/${clock.id}`));
    const customer = await stripe.request('POST', '/v1/customers', { test_clock: clock.id, metadata: { creator_id: creatorId } });
    const pm = await stripe.request('POST', '/v1/payment_methods/pm_card_visa/attach', { customer: customer.id });
    await stripe.request('POST', `/v1/customers/${customer.id}`, { invoice_settings: { default_payment_method: pm.id } });
    // The creator's customer, as ensureCustomer would have stored it.
    await t.pool.query(`insert into payments_customers (creator_id, stripe_customer_id) values ($1, $2)`, [creatorId, customer.id]);

    const sub = await stripe.request('POST', '/v1/subscriptions', { customer: customer.id, items: [{ price: env.STRIPE_PLAN_PRICE_ID }], default_payment_method: pm.id });
    expect(sub.status).toBe('active');
    const first = await stripe.request('GET', `/v1/invoices/${sub.latest_invoice}`);
    expect(first).toMatchObject({ status: 'paid', amount_paid: 1900, currency: 'usd', billing_reason: 'subscription_create' });

    const firstEvents = await eventsFor('invoice.paid', first.id);
    expect(firstEvents.length, 'Stripe listed the invoice.paid event of the first invoice').toBeGreaterThan(0);
    const d1 = await deliver(firstEvents[0]);
    expect(d1).toMatchObject({ status: 200, body: { outcome: 'granted' } });
    expect((await deliver(firstEvents[0])).body.outcome).toBe('duplicate_event');
    for (const type of ['customer.subscription.created', 'customer.subscription.updated']) {
      for (const e of await eventsFor(type, sub.id, 5_000)) expect((await deliver(e)).status).toBe(200);
    }
    expect(await planFor(t.pool, creatorId)).toMatchObject({ active: true, status: 'active' });

    // The renewal: move the clock past the period's end (plus the hour an invoice stays a draft).
    const periodEnd: number = sub.items.data[0].current_period_end;
    await stripe.request('POST', `/v1/test_helpers/test_clocks/${clock.id}/advance`, { frozen_time: periodEnd + 2 * 3600 });
    for (let i = 0; i < 90; i++) {
      const c = await stripe.request('GET', `/v1/test_helpers/test_clocks/${clock.id}`);
      if (c.status === 'ready') break;
      await sleep(2000);
    }
    const invoices = await stripe.request('GET', '/v1/invoices', { subscription: sub.id, limit: 10 });
    const renewal = (invoices.data as StripeObject[]).find((i) => i.billing_reason === 'subscription_cycle');
    expect(renewal, 'a renewal invoice').toBeDefined();
    expect(renewal).toMatchObject({ status: 'paid', amount_paid: 1900 });
    const renewalEvents = await eventsFor('invoice.paid', renewal!.id);
    expect(renewalEvents.length, 'Stripe listed the invoice.paid event of the renewal').toBeGreaterThan(0);
    expect((await deliver(renewalEvents[0])).body.outcome).toBe('granted');
    expect((await deliver(renewalEvents[0])).body.outcome).toBe('duplicate_event');
    expect((await deliver(firstEvents[0])).body.outcome).toBe('duplicate_event');

    const grants = await t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId]);
    const m1 = month(first.lines.data[0].period.start);
    const m2 = month(renewal!.lines.data[0].period.start);
    expect(m1).not.toBe(m2);
    expect(grants.rows.map((r) => r.billing_month)).toEqual([m1, m2]);
    // 20,000 granted, trimmed to the 5,000 cap at the turn, then 20,000 more.
    const sum = await t.pool.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id = $1`, [creatorId]);
    expect(Number(sum.rows[0].s)).toBe(25_000 * CREDIT);

    // A pack's page for this creator, now on a plan: the address and amounts Stripe returns. Paying it needs a browser.
    const page = await startPackCheckout({ db: t.pool, stripe, env }, { creatorId, packKey: 'small' });
    cleanup.push(() => stripe.request('POST', `/v1/checkout/sessions/${page.sessionId}/expire`));
    expect(page.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const ps = await stripe.request('GET', `/v1/checkout/sessions/${page.sessionId}`, { expand: ['line_items'] });
    const packs = JSON.parse(env.CREDIT_PACKS);
    expect(ps).toMatchObject({ mode: 'payment', amount_total: 500, currency: 'usd', payment_status: 'unpaid' });
    expect(ps.line_items.data[0]).toMatchObject({ quantity: 1, price: { id: packs[0].priceId, unit_amount: 500 } });

    // The portal (cancel, change card): opens for this customer (checked 2026-12-05: the test account's default portal
    // settings exist; a new account may need them saved once in Stripe's dashboard).
    const portal = await startPortal({ db: t.pool, stripe, env }, { creatorId });
    expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.com\//);

    // Fault 1 of docs/verification/day2-2026-12-05.md section 4, against real Stripe: a creator already subscribed gets
    // no plan page (Stripe's own list decides), and a second subscription Stripe reports is cancelled at once (DELETE
    // with cancellation_details in the query), its paid invoice granting nothing.
    await expect(startPlanCheckout({ db: t.pool, stripe, env }, { creatorId })).rejects.toMatchObject({ code: 'already_subscribed' });
    const sub2 = await stripe.request('POST', '/v1/subscriptions', { customer: customer.id, items: [{ price: env.STRIPE_PLAN_PRICE_ID }], default_payment_method: pm.id });
    expect(sub2.status).toBe('active');
    const created2 = await eventsFor('customer.subscription.created', sub2.id);
    expect(created2.length, 'Stripe listed the second subscription\'s created event').toBeGreaterThan(0);
    expect((await deliver(created2[0])).body.outcome).toBe('alerted');
    const after2 = await stripe.request('GET', `/v1/subscriptions/${sub2.id}`);
    expect(after2.status).toBe('canceled');
    expect(after2.cancellation_details?.comment).toBe(DUPLICATE_MARKER);
    expect((await stripe.request('GET', `/v1/subscriptions/${sub.id}`)).status).toBe('active');
    const paid2 = await eventsFor('invoice.paid', sub2.latest_invoice);
    expect(paid2.length, 'Stripe listed the second subscription\'s invoice.paid event').toBeGreaterThan(0);
    expect((await deliver(paid2[0])).body.outcome).toBe('alerted');
    const grants2 = await t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId]);
    expect(grants2.rows.map((r) => r.billing_month)).toEqual([m1, m2]);
  }, 600_000);

  it('a second plan page expires the first at real Stripe', async () => {
    const { creatorId } = await newCreator(t.pool);
    const p1 = await startPlanCheckout({ db: t.pool, stripe, env }, { creatorId });
    const { rows } = await t.pool.query(`select stripe_customer_id from payments_customers where creator_id = $1`, [creatorId]);
    cleanup.push(() => stripe.request('DELETE', `/v1/customers/${rows[0].stripe_customer_id}`));
    const p2 = await startPlanCheckout({ db: t.pool, stripe, env }, { creatorId });
    cleanup.push(() => stripe.request('POST', `/v1/checkout/sessions/${p2.sessionId}/expire`));
    expect((await stripe.request('GET', `/v1/checkout/sessions/${p1.sessionId}`)).status).toBe('expired');
    expect((await stripe.request('GET', `/v1/checkout/sessions/${p2.sessionId}`)).status).toBe('open');
  }, 60_000);
});
