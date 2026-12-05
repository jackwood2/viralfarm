// REQ-MON-16 against the REAL Stripe, TEST mode only. Skipped unless STRIPE_TEST_MODE_TESTS=1.
//
//   STRIPE_TEST_MODE_TESTS=1 npx vitest run tests/req-mon-16-stripe-test-mode.spec.ts
//
// Needs STRIPE_SECRET_KEY (a sk_test_ key; read from `.env` into this file's memory only, as
// tests/payments-stripe-test-mode.spec.ts does) and the local Postgres. Test clocks drive time. Two plans, the account's
// $19 and $49 monthly prices (tools/payments/stripe-setup.ts, idempotent). One upgrade and one downgrade, each through to
// the next invoice; Stripe's real events fed to our receiver (signed with a local secret: no endpoint is registered for
// this machine), which fetches every object again from Stripe. Everything made is deleted at the end (the clocks with
// their customers and subscriptions).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, newCreator, CREDIT } from './helpers/credits-db';
import { StripeClient, changePlan, createStripeWebhookHandler, signStripePayload, planFor, type StripeObject } from '../lib/payments';
import { setupStripe } from '../tools/payments/stripe-setup';

const RUN = process.env.STRIPE_TEST_MODE_TESTS === '1';
const WHSEC = 'whsec_localTestSecretNotFromStripe';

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

describe.skipIf(!RUN)('REQ-MON-16 against real Stripe test mode: an upgrade and a downgrade, each through to the next invoice', () => {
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
  async function eventsFor(type: string, objectId: string, timeoutMs = 90_000): Promise<StripeObject[]> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const list = await stripe.request('GET', '/v1/events', { type, created: { gte: startedAt }, limit: 100 });
      const found = (list.data as StripeObject[]).filter((e) => e.data?.object?.id === objectId);
      if (found.length || Date.now() > until) return found;
      await sleep(2000);
    }
  }
  async function advance(clock: string, to: number) {
    await stripe.request('POST', `/v1/test_helpers/test_clocks/${clock}/advance`, { frozen_time: to });
    for (let i = 0; i < 120; i++) {
      if ((await stripe.request('GET', `/v1/test_helpers/test_clocks/${clock}`)).status === 'ready') return;
      await sleep(2000);
    }
    throw new Error('the test clock did not finish advancing');
  }
  const balanceOf = async (creatorId: string) => Number((await t.pool.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id = $1`, [creatorId])).rows[0].s);

  /** A creator on a clock, with a card, subscribed to `price`, its first invoice's notice delivered (granted). */
  async function subscribed(price: string, label: string) {
    const { creatorId } = await newCreator(t.pool);
    const now = Math.floor(Date.now() / 1000);
    const clock = await stripe.request('POST', '/v1/test_helpers/test_clocks', { frozen_time: now, name: `viralfarm REQ-MON-16 ${label}` });
    cleanup.push(() => stripe.request('DELETE', `/v1/test_helpers/test_clocks/${clock.id}`));
    const customer = await stripe.request('POST', '/v1/customers', { test_clock: clock.id, metadata: { creator_id: creatorId } });
    const pm = await stripe.request('POST', '/v1/payment_methods/pm_card_visa/attach', { customer: customer.id });
    await stripe.request('POST', `/v1/customers/${customer.id}`, { invoice_settings: { default_payment_method: pm.id } });
    await t.pool.query(`insert into payments_customers (creator_id, stripe_customer_id) values ($1, $2)`, [creatorId, customer.id]);
    const sub = await stripe.request('POST', '/v1/subscriptions', { customer: customer.id, items: [{ price }], default_payment_method: pm.id });
    expect(sub.status).toBe('active');
    const first = await eventsFor('invoice.paid', sub.latest_invoice);
    expect(first.length, 'the first invoice.paid event').toBeGreaterThan(0);
    expect((await deliver(first[0])).body.outcome).toBe('granted');
    for (const e of await eventsFor('customer.subscription.created', sub.id, 5_000)) await deliver(e);
    return { creatorId, clock: clock.id as string, now, sub };
  }

  beforeAll(async () => {
    stripe = new StripeClient({ secretKey: testKey(), timeoutMs: 30_000 });
    const r = await setupStripe(stripe, { plan: { amountCents: 1900, currency: 'usd' }, extraPlans: [{ amountCents: 4900, currency: 'usd' }], packs: [] });
    const plans = [
      { key: 'basic', priceId: r.planPriceId, priceCents: 1900, currency: 'usd', monthlyCredits: 20_000, rolloverCapCredits: 5_000, planEndKeepCredits: 0 },
      { key: 'pro', priceId: r.extraPlanPriceIds[0], priceCents: 4900, currency: 'usd', monthlyCredits: 60_000, rolloverCapCredits: 15_000, planEndKeepCredits: 0 },
    ];
    env = {
      ...CREDITS_ENV, PLAN_MONTHLY_CREDITS: '', ROLLOVER_CAP_CREDITS: '', PLANS: JSON.stringify(plans), STRIPE_WEBHOOK_SECRET: WHSEC, CREDIT_PACKS: '[]',
      CHECKOUT_SUCCESS_URL: 'https://app.example.com/billing/done', CHECKOUT_CANCEL_URL: 'https://app.example.com/billing/cancelled', PORTAL_RETURN_URL: 'https://app.example.com/billing',
    };
    t = await createLedgerTestDb('mon16stripe');
    server = http.createServer(createStripeWebhookHandler({ pool: t.pool, stripe, env }));
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stripe/webhook`;
  }, 180_000);

  afterAll(async () => {
    for (const c of cleanup.reverse()) await c().catch(() => {});
    await new Promise<void>((r) => server?.close(() => r()));
    await t?.drop();
  }, 120_000);

  it('an upgrade: the new plan charged in full now, a new month from that day, credits kept and the new plan\'s added; its next month at the new plan', async () => {
    const plans = JSON.parse(env.PLANS);
    const { creatorId, clock, now, sub } = await subscribed(plans[0].priceId, 'upgrade');
    expect(await balanceOf(creatorId)).toBe(20_000 * CREDIT);
    await advance(clock, now + 10 * 86400);
    const r = await changePlan({ db: t.pool, stripe, env }, { creatorId, planKey: 'pro' });
    expect(r).toMatchObject({ kind: 'upgrade', from: 'basic', to: 'pro', payment: 'paid' });
    const s = await stripe.request('GET', `/v1/subscriptions/${sub.id}`);
    expect(s.items.data).toHaveLength(1);
    expect(s.items.data[0].price.id).toBe(plans[1].priceId);
    expect(Math.abs(s.items.data[0].current_period_start - (now + 10 * 86400))).toBeLessThan(120);
    const inv = await stripe.request('GET', `/v1/invoices/${s.latest_invoice}`);
    expect(inv).toMatchObject({ billing_reason: 'subscription_update', status: 'paid', amount_paid: 4900 });
    expect(inv.lines.data).toHaveLength(1);
    const live = await stripe.request('GET', '/v1/subscriptions', { customer: s.customer, status: 'all' });
    expect((live.data as StripeObject[]).filter((x) => x.status !== 'canceled')).toHaveLength(1);
    const ev = await eventsFor('invoice.paid', inv.id);
    expect(ev.length, 'the upgrade invoice.paid event').toBeGreaterThan(0);
    expect((await deliver(ev[0])).body.outcome).toBe('granted');
    expect((await deliver(ev[0])).body.outcome).toBe('duplicate_event');
    expect(await balanceOf(creatorId)).toBe(80_000 * CREDIT);
    for (const e of await eventsFor('customer.subscription.updated', sub.id, 5_000)) await deliver(e);
    expect(await planFor(t.pool, creatorId, { env })).toMatchObject({ active: true, planKey: 'pro', paidPlanKey: null });
    // The next invoice: a month after the upgrade, at the new plan; the turn trims to pro's 15,000 cap, then 60,000.
    await advance(clock, s.items.data[0].current_period_end + 2 * 3600);
    const list = await stripe.request('GET', '/v1/invoices', { subscription: sub.id, limit: 10 });
    const renewal = (list.data as StripeObject[]).find((i) => i.billing_reason === 'subscription_cycle');
    expect(renewal).toMatchObject({ status: 'paid', amount_paid: 4900 });
    const ev2 = await eventsFor('invoice.paid', renewal!.id);
    expect((await deliver(ev2[0])).body.outcome).toBe('granted');
    expect(await balanceOf(creatorId)).toBe((15_000 + 60_000) * CREDIT);
  }, 900_000);

  it('a downgrade: nothing changes until the paid month ends; then the cheaper plan\'s first payment trims to ITS cap and grants', async () => {
    const plans = JSON.parse(env.PLANS);
    const { creatorId, clock, now, sub } = await subscribed(plans[1].priceId, 'downgrade');
    expect(await balanceOf(creatorId)).toBe(60_000 * CREDIT);
    await advance(clock, now + 5 * 86400);
    const before = await stripe.request('GET', '/v1/invoices', { subscription: sub.id, limit: 10 });
    const r = await changePlan({ db: t.pool, stripe, env }, { creatorId, planKey: 'basic' });
    expect(r).toMatchObject({ kind: 'downgrade', from: 'pro', to: 'basic' });
    const s = await stripe.request('GET', `/v1/subscriptions/${sub.id}`);
    expect(s.items.data[0].current_period_start).toBe(sub.items.data[0].current_period_start); // same billing dates
    expect(r.takesEffectAt?.getTime()).toBe(s.items.data[0].current_period_end * 1000);
    const after = await stripe.request('GET', '/v1/invoices', { subscription: sub.id, limit: 10 });
    expect(after.data.length).toBe(before.data.length); // nothing invoiced now
    for (const e of await eventsFor('customer.subscription.updated', sub.id, 30_000)) await deliver(e);
    expect(await balanceOf(creatorId)).toBe(60_000 * CREDIT);
    expect(await planFor(t.pool, creatorId, { env })).toMatchObject({ planKey: 'basic', paidPlanKey: 'pro' });
    // The paid month ends: the renewal at the cheaper price.
    await advance(clock, s.items.data[0].current_period_end + 2 * 3600);
    const list = await stripe.request('GET', '/v1/invoices', { subscription: sub.id, limit: 10 });
    const renewal = (list.data as StripeObject[]).find((i) => i.billing_reason === 'subscription_cycle');
    expect(renewal).toMatchObject({ status: 'paid', amount_paid: 1900 });
    const ev = await eventsFor('invoice.paid', renewal!.id);
    expect((await deliver(ev[0])).body.outcome).toBe('granted');
    expect(await balanceOf(creatorId)).toBe((5_000 + 20_000) * CREDIT);
  }, 900_000);
});
