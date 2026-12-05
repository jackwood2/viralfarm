// lib/payments: the faults of docs/verification/day2-2026-12-05.md section 4, and the mutation survivors of its
// section 6 (slice D) that matter. Runs against the Stripe stand-in (tests/helpers/stripe-standin.ts) and throwaway
// local Postgres databases, never against Stripe itself.
//
// 1. A creator never holds two paying subscriptions: a second plan page expires the first at Stripe; a creator with a
//    live subscription at Stripe gets no new page; a second subscription Stripe reports anyway is cancelled at Stripe at
//    once, raised, and its payment grants nothing.
// 2. A creator whose plan is overdue (past_due, unpaid, incomplete, paused) is sent to the hosted portal.
// 3. Every statement runs after `set local role` (deps.dbRole): proved with a login that can do nothing else.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { paymentsHarness, subscribe, renew, buyPack, balanceOf, activePlanFlag, alertsOf, WHSEC, PLAN_PRICE, at, type PaymentsHarness } from './helpers/payments';
import { CREDIT, newCreator } from './helpers/credits-db';
import { createLedgerTestDb } from './helpers/ledger-db';
import {
  startPlanCheckout, startPackCheckout, startPortal, planFor, hasActivePlan, customerOf, ensureCustomer, signStripePayload,
  createStripeWebhookHandler, PaymentsError, PlanNeedsPaymentError, claimCreator, releaseClaim,
} from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('pfix2')));
afterAll(async () => h?.close());

const grantsOf = async (hh: PaymentsHarness, creatorId: string) =>
  (await hh.t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId])).rows.map((r) => r.billing_month);

const customerIdOf = async (hh: PaymentsHarness, creatorId: string) =>
  (await hh.t.pool.query(`select stripe_customer_id from payments_customers where creator_id = $1`, [creatorId])).rows[0].stripe_customer_id as string;

const openPlanPages = (hh: PaymentsHarness, customer: string) =>
  [...hh.stripe.sessions.values()].filter((s) => s.customer === customer && s.mode === 'subscription' && s.status === 'open');

/** Stripe's side after the creator paid an opened plan page: a subscription and its paid first invoice. */
function payPlanPage(hh: PaymentsHarness, sessionId: string, day: string, o: { status?: string; invoiceStatus?: string } = {}) {
  const session = hh.stripe.sessions.get(sessionId)!;
  const start = at(day);
  const sub = hh.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, status: o.status ?? 'active', periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = hh.stripe.addInvoice({
    customer: session.customer, subscription: sub.id, status: o.invoiceStatus ?? 'paid', amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create',
    lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }],
  });
  hh.stripe.completeSession(sessionId, { paymentStatus: o.invoiceStatus === 'open' ? 'unpaid' : 'paid', subscription: sub.id });
  return { sub, inv };
}

/** A second subscription made on Stripe's side for a creator's customer (two pages paid before our fix, the dashboard, a script). */
function secondSubscription(hh: PaymentsHarness, customer: string, day: string, status = 'active') {
  const start = at(day);
  const sub = hh.stripe.addSubscription({ customer, priceId: PLAN_PRICE, status, periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = hh.stripe.addInvoice({
    customer, subscription: sub.id, status: status === 'active' ? 'paid' : 'open', amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create',
    lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }],
  });
  return { sub, inv };
}

describe('fault 1: one plan page at a time', () => {
  it('a second plan page expires the first at Stripe before the new one is opened; the first can no longer be paid', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    const p2 = await startPlanCheckout(h.deps, { creatorId });
    expect(p2.sessionId).not.toBe(p1.sessionId);
    expect(h.stripe.sessions.get(p1.sessionId)!.status).toBe('expired');
    expect(openPlanPages(h, await customerIdOf(h, creatorId)).map((s) => s.id)).toEqual([p2.sessionId]);
  });

  it('five plan pages asked for at once (a double click, several tabs): exactly one stays open', async () => {
    const creatorId = await h.creator();
    await ensureCustomer(h.deps, creatorId);
    const pages = await Promise.all(Array.from({ length: 5 }, () => startPlanCheckout(h.deps, { creatorId })));
    const open = openPlanPages(h, await customerIdOf(h, creatorId)).map((s) => s.id);
    expect(open).toHaveLength(1);
    expect(pages.map((p) => p.sessionId)).toContain(open[0]);
  });

  it('a page Stripe holds open that we never recorded (a crash after Stripe made it) is expired too', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    // Our record of the page lost: only Stripe's list knows it.
    const fresh = await paymentsHarnessCopyWithoutRecord(p1.sessionId);
    expect(fresh).toBe(0);
    await startPlanCheckout(h.deps, { creatorId });
    expect(h.stripe.sessions.get(p1.sessionId)!.status).toBe('expired');
  });

  it('a page paid at the moment we try to expire it: the new page is refused (already_subscribed), nothing else opened', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    const before = h.stripe.sessions.size;
    h.stripe.onExpire = (id) => {
      if (id === p1.sessionId) payPlanPage(h, p1.sessionId, '2027-01-05');
    };
    try {
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'already_subscribed' });
    } finally {
      h.stripe.onExpire = null;
    }
    expect(h.stripe.sessions.size).toBe(before);
  });

  it('a subscription Stripe already holds as active, before its notice reached us: no new page (already_subscribed)', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    payPlanPage(h, p1.sessionId, '2027-01-05');
    expect(await activePlanFlag(h, creatorId)).toBe(false); // no notice yet
    await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'already_subscribed' });
  });

  it('a pack page is not expired by a plan page, and plan pages of another creator are untouched', async () => {
    const a = await h.creator();
    const b = await h.creator();
    await h.deliver('invoice.paid', (await subscribe(h, a, '2027-01')).inv.id);
    const pack = await startPackCheckout(h.deps, { creatorId: a, packKey: 'small' });
    const pb = await startPlanCheckout(h.deps, { creatorId: b });
    await expect(startPlanCheckout(h.deps, { creatorId: a })).rejects.toMatchObject({ code: 'already_subscribed' });
    expect(h.stripe.sessions.get(pack.sessionId)!.status).toBe('open');
    expect(h.stripe.sessions.get(pb.sessionId)!.status).toBe('open');
  });
});

/** Deletes our record of a page (as if the insert after Stripe's answer never happened); returns how many remain. */
async function paymentsHarnessCopyWithoutRecord(sessionId: string): Promise<number> {
  await h.t.pool.query(`delete from payments_checkouts where stripe_session_id = $1`, [sessionId]);
  return Number((await h.t.pool.query(`select count(*)::int as n from payments_checkouts where stripe_session_id = $1`, [sessionId])).rows[0].n);
}

describe('fault 1: a second subscription Stripe reports anyway is cancelled at once and grants nothing', () => {
  it('the newer of two active subscriptions is cancelled at Stripe on its first notice; its paid invoice grants nothing; returned automatically (decision 117)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const dup = secondSubscription(h, s.customer, '2027-01-06');
    // The duplicate's paid invoice arrives first, before anything about the first subscription.
    const d = await h.deliver('invoice.paid', dup.inv.id);
    expect(d.body.outcome).toBe('alerted');
    expect(h.stripe.subscriptions.get(dup.sub.id)!.status).toBe('canceled');
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('active');
    expect(h.stripe.requests.filter((r) => r.method === 'DELETE')).toEqual(expect.arrayContaining([expect.objectContaining({ path: `/v1/subscriptions/${dup.sub.id}` })]));
    expect(await grantsOf(h, creatorId)).toEqual([]);
    // The first subscription's invoice then grants the month as usual.
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('granted');
    expect(await grantsOf(h, creatorId)).toEqual(['2027-01']);
    expect(await activePlanFlag(h, creatorId)).toBe(true);
    const mine = (await alertsOf(h)).filter((a) => a.detail.creator === creatorId);
    const second = mine.find((a) => a.kind === 'payment_second_subscription')!;
    expect(second.detail).toMatchObject({ cancelled: [dup.sub.id], keeper: s.sub.id });
    // Decision 117: the same plan, the kept one older, active and paid at Stripe: the duplicate's payment is returned.
    const paid = mine.find((a) => a.kind === 'payment_duplicate_refunded')!;
    expect(paid.detail).toMatchObject({ invoice: dup.inv.id, subscription: dup.sub.id, paid: 1900, currency: 'usd', keeper: s.sub.id });
    const { rows } = await h.t.pool.query(`select status from payments_subscriptions where stripe_subscription_id = $1`, [dup.sub.id]);
    expect(rows.map((r) => r.status)).toEqual(['canceled']);
  });

  it('a later notice about the cancelled duplicate (its invoice delivered again under a new event, a renewal it can no longer have) still grants nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-02');
    const dup = secondSubscription(h, s.customer, '2027-02-06');
    expect((await h.deliver('customer.subscription.created', dup.sub.id)).body.outcome).toBe('alerted');
    expect(h.stripe.subscriptions.get(dup.sub.id)!.status).toBe('canceled');
    // Now only one subscription is live; the duplicate's paid invoice comes later: nothing granted, raised.
    const d = await h.deliver('invoice.paid', dup.inv.id);
    expect(d.body.outcome).toBe('alerted');
    expect(await grantsOf(h, creatorId)).toEqual([]);
    expect((await alertsOf(h, 'payment_duplicate_refunded')).some((a) => a.detail.invoice === dup.inv.id)).toBe(true); // decision 117
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('granted');
  });

  it('the one kept is the one in good standing: an older incomplete subscription is cancelled, the newer active one kept', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-03', { status: 'incomplete', invoiceStatus: 'open' });
    const good = secondSubscription(h, s.customer, '2027-03-06', 'active');
    expect((await h.deliver('invoice.paid', good.inv.id)).body.outcome).toBe('granted');
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('canceled');
    expect(h.stripe.subscriptions.get(good.sub.id)!.status).toBe('active');
    expect(await activePlanFlag(h, creatorId)).toBe(true);
  });

  it('a plan page completed while another subscription is live: the newer subscription is cancelled on the checkout notice', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-04');
    await h.deliver('invoice.paid', s.inv.id);
    const dup = secondSubscription(h, s.customer, '2027-04-07');
    // A page we did not open would be unknown; play one we opened, completed with the duplicate.
    const page = await h.t.pool.query(
      `insert into payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, price_id, amount_cents, currency, had_paid_plan)
       values ($1, $2, $3, 'plan', $4, 1900, 'usd', false) returning stripe_session_id`,
      ['cs_test_dup' + randomBytes(6).toString('hex'), creatorId, s.customer, PLAN_PRICE],
    );
    const sid = page.rows[0].stripe_session_id;
    h.stripe.sessions.set(sid, { ...h.stripe.sessions.get(s.page.sessionId)!, id: sid, subscription: dup.sub.id, status: 'complete' });
    expect((await h.deliver('checkout.session.completed', sid)).body.outcome).toBe('alerted');
    expect(h.stripe.subscriptions.get(dup.sub.id)!.status).toBe('canceled');
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('active');
  });

  it('two notices of two subscriptions at once cancel exactly one of them', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-05');
    const dup = secondSubscription(h, s.customer, '2027-05-06');
    const rs = await Promise.all([
      h.deliver('customer.subscription.created', s.sub.id),
      h.deliver('customer.subscription.created', dup.sub.id),
      h.deliver('invoice.paid', s.inv.id),
      h.deliver('invoice.paid', dup.inv.id),
    ]);
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('active');
    expect(h.stripe.subscriptions.get(dup.sub.id)!.status).toBe('canceled');
    expect(await grantsOf(h, creatorId)).toEqual(['2027-05']);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});

describe('fault 2: an overdue plan is paid in the portal, not replaced', () => {
  for (const status of ['past_due', 'unpaid', 'incomplete', 'paused']) {
    it(`a creator whose subscription is ${status} is sent to the hosted portal; no plan page is opened`, async () => {
      const creatorId = await h.creator();
      const s = await subscribe(h, creatorId, '2027-01');
      await h.deliver('invoice.paid', s.inv.id);
      h.stripe.subscriptions.get(s.sub.id)!.status = status;
      const before = h.stripe.sessions.size;
      const e = await startPlanCheckout(h.deps, { creatorId }).catch((x) => x);
      expect(e).toBeInstanceOf(PlanNeedsPaymentError);
      expect(e).toBeInstanceOf(PaymentsError);
      expect(e.code).toBe('plan_needs_payment');
      expect(e.subscriptionStatus).toBe(status);
      expect(e.portalUrl).toMatch(/^https:\/\/billing\.stripe\.com\//);
      expect(h.stripe.sessions.size).toBe(before);
    });
  }

  it('a creator whose subscription was cancelled or expired unpaid may subscribe again', async () => {
    for (const status of ['canceled', 'incomplete_expired']) {
      const creatorId = await h.creator();
      const s = await subscribe(h, creatorId, '2027-01');
      h.stripe.subscriptions.get(s.sub.id)!.status = status;
      await h.deliver('customer.subscription.updated', s.sub.id);
      const p = await startPlanCheckout(h.deps, { creatorId });
      expect(h.stripe.sessions.get(p.sessionId)!.status).toBe('open');
    }
  });
});

describe('fault 3: every statement runs after the switch to the server role', () => {
  it('a login that can only become service_role: the hosted pages, the plan reads and every notice work with dbRole, and fail without it', async () => {
    const t = await createLedgerTestDb('pfix2role');
    const role = `vf_fix2_login_${process.pid}`;
    const pass = randomBytes(12).toString('hex');
    let pool: pg.Pool | null = null;
    let server: http.Server | null = null;
    try {
      await t.pool.query(`create role ${role} login noinherit password '${pass}'`);
      await t.pool.query(`grant service_role to ${role}`);
      const u = new URL(t.url);
      u.username = role;
      u.password = pass;
      pool = new pg.Pool({ connectionString: u.toString(), max: 4 });
      pool.on('error', () => {});
      // Without the switch this login reads nothing of ours (the test would be blind otherwise).
      await expect(pool.query('select 1 from public.creators limit 1')).rejects.toMatchObject({ code: '42501' });

      const { creatorId } = await newCreator(t.pool);
      const deps = { db: pool, stripe: h.client, env: h.env, dbRole: 'service_role' };
      const noRole = { db: pool, stripe: h.client, env: h.env };
      await expect(startPlanCheckout(noRole, { creatorId })).rejects.toMatchObject({ code: '42501' });

      const page = await startPlanCheckout(deps, { creatorId });
      expect(await customerOf(pool, creatorId, { dbRole: 'service_role' })).toMatch(/^cus_/);
      const { sub, inv } = payPlanPage(h, page.sessionId, '2027-01-05');
      const logs: string[] = [];
      server = http.createServer(createStripeWebhookHandler({ pool, stripe: h.client, env: h.env, dbRole: 'service_role', log: (l) => logs.push(l) }));
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const send = async (type: string, id: string) => {
        const body = JSON.stringify({ id: 'evt_fix2' + randomBytes(6).toString('hex'), object: 'event', type, livemode: false, data: { object: { id } } });
        const r = await fetch(url, { method: 'POST', headers: { 'stripe-signature': signStripePayload(body, WHSEC) }, body });
        return { status: r.status, body: await r.json() };
      };
      // Every kind of notice the receiver acts on, each reading before its transaction in the old code.
      expect(await send('invoice.paid', inv.id), logs.join(' | ')).toMatchObject({ status: 200, body: { outcome: 'granted' } });
      expect((await send('customer.subscription.created', sub.id)).status).toBe(200);
      expect((await send('checkout.session.completed', page.sessionId)).status).toBe(200);
      expect(await planFor(pool, creatorId, { dbRole: 'service_role' })).toMatchObject({ active: true, status: 'active' });
      expect(await hasActivePlan(pool, creatorId, { dbRole: 'service_role' })).toBe(true);
      const pack = await startPackCheckout(deps, { creatorId, packKey: 'small' });
      h.stripe.completeSession(pack.sessionId, { paymentStatus: 'paid' });
      expect((await send('checkout.session.completed', pack.sessionId)).body.outcome).toBe('granted');
      expect((await send('checkout.session.async_payment_failed', pack.sessionId)).status).toBe(200);
      const ch = h.stripe.addCharge({ customer: h.stripe.sessions.get(page.sessionId)!.customer, paymentIntent: h.stripe.sessions.get(pack.sessionId)!.payment_intent, amountRefunded: 500 });
      expect((await send('charge.refunded', ch.id)).body.outcome).toBe('alerted');
      const dp = h.stripe.addDispute({ charge: ch.id, paymentIntent: ch.payment_intent, amount: 500 });
      expect((await send('charge.dispute.created', dp.id)).body.outcome).toBe('alerted');
      h.stripe.subscriptions.get(sub.id)!.status = 'past_due';
      const feb = renew(h, sub, '2027-02', { status: 'open' });
      expect((await send('invoice.payment_failed', feb.id)).status).toBe(200);
      const portal = await startPortal(deps, { creatorId });
      expect(portal.url).toMatch(/^https:\/\//);
      await expect(startPlanCheckout(deps, { creatorId })).rejects.toBeInstanceOf(PlanNeedsPaymentError);
      expect(logs.filter((l) => /failed/.test(l))).toEqual([]);
      const bal = await t.pool.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id = $1`, [creatorId]);
      expect(Number(bal.rows[0].s)).toBe(25_000 * CREDIT);
    } finally {
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
      await pool?.end();
      await t.drop();
      const a2 = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await a2.connect();
      try {
        await a2.query(`drop role if exists ${role}`);
      } finally {
        await a2.end();
      }
    }
  });
});

describe('the mutation survivors of slice D', () => {
  it('W24: a subscription copy fetched earlier but written later does not overwrite the later one', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'past_due';
    // Hold notice A after its fetch (on its own event lock), so it writes last with the earlier copy.
    const eventA = 'evt_w24a' + randomBytes(6).toString('hex');
    const holder = await h.t.pool.connect();
    try {
      await holder.query('begin');
      await holder.query(`select pg_advisory_xact_lock(hashtextextended($1, 7041))`, [eventA]);
      const a = h.deliver('customer.subscription.updated', s.sub.id, { eventId: eventA });
      await waitForAdvisoryWaiter(h);
      h.stripe.subscriptions.get(s.sub.id)!.status = 'active';
      expect((await h.deliver('customer.subscription.updated', s.sub.id)).status).toBe(200);
      await holder.query('commit');
      expect((await a).status).toBe(200);
    } finally {
      holder.release();
    }
    const { rows } = await h.t.pool.query(`select status from payments_subscriptions where stripe_subscription_id = $1`, [s.sub.id]);
    expect(rows[0].status).toBe('active');
    expect(await activePlanFlag(h, creatorId)).toBe(true);
  });

  it('W25: the receiver serializes a creator\'s payment writes on the creator lock; the plan page waits for the creator\'s claim, holding nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const holder = await h.t.pool.connect();
    let settled = false;
    try {
      await holder.query('begin');
      await holder.query(`select pg_advisory_xact_lock(hashtextextended($1, 7042))`, [`payments_creator:${creatorId}`]);
      const d = h.deliver('invoice.paid', s.inv.id).then((r) => ((settled = true), r));
      await new Promise((r) => setTimeout(r, 600));
      expect(settled, 'the notice waits for the creator lock').toBe(false);
      expect(await balanceOf(h, creatorId)).toBe(0);
      await holder.query('commit');
      expect((await d).body.outcome).toBe('granted');
    } finally {
      holder.release();
    }
    // The plan page and a notice that settles a second subscription at Stripe share the creator's CLAIM instead
    // (lib/payments/claim.ts, migration 20261205070000): a row with an expiry, taken and given back in short
    // transactions, so no database connection or lock is held while Stripe is asked (verification of 2026-12-05, B1
    // new fault 1). While another holds it, the plan page waits for it (holding nothing) and then opens.
    const other = await h.creator();
    await ensureCustomer(h.deps, other);
    const token = await claimCreator(h.t.pool, undefined, other, { waitMs: 1000 });
    let opened = false;
    const p = startPlanCheckout(h.deps, { creatorId: other }).then((r) => ((opened = true), r));
    await new Promise((r) => setTimeout(r, 600));
    expect(opened, 'the plan page waits for the creator\'s claim').toBe(false);
    // Meanwhile nothing of the pool is held: another creator's statement runs at once.
    const t0 = Date.now();
    await h.t.pool.query('select 1');
    expect(Date.now() - t0).toBeLessThan(500);
    await releaseClaim(h.t.pool, undefined, other, token);
    expect((await p).url).toMatch(/^https:\/\//);
  });

  it('W26: a subscription updated to canceled (not deleted) is raised as cancelled and the plan flag drops', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    expect((await h.deliver('customer.subscription.updated', s.sub.id)).body.outcome).toBe('alerted');
    expect((await alertsOf(h, 'payment_subscription_cancelled')).some((a) => a.detail.subscription === s.sub.id)).toBe(true);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
  });

  it('W27: a serialization failure in the event\'s transaction is retried and the notice is handled once', async () => {
    const hh = await paymentsHarness('pfix2retry');
    try {
      await hh.t.pool.query(`create sequence fix2_fail_once`);
      await hh.t.pool.query(`create function fix2_fail_first() returns trigger language plpgsql as $$
        begin
          if nextval('fix2_fail_once') = 1 then raise exception 'played serialization failure' using errcode = '40001'; end if;
          return new;
        end $$`);
      await hh.t.pool.query(`create trigger fix2_fail_first before insert on payments_events for each row execute function fix2_fail_first()`);
      const creatorId = await hh.creator();
      const s = await subscribe(hh, creatorId, '2027-01');
      const d = await hh.deliver('invoice.paid', s.inv.id);
      expect(d, hh.logs.join(' | ')).toMatchObject({ status: 200, body: { outcome: 'granted' } });
      expect(await balanceOf(hh, creatorId)).toBe(20_000 * CREDIT);
      expect(Number((await hh.t.pool.query(`select last_value from fix2_fail_once`)).rows[0].last_value)).toBe(2);
    } finally {
      await hh.close();
    }
  });

  it('W30: a paid pack page with no payment id is raised and grants nothing', async () => {
    const creatorId = await h.creator();
    await h.deliver('invoice.paid', (await subscribe(h, creatorId, '2027-01')).inv.id);
    const p = await buyPack(h, creatorId, 'small');
    h.stripe.sessions.get(p.page.sessionId)!.payment_intent = null;
    const d = await h.deliver('checkout.session.completed', p.page.sessionId);
    expect(d.body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    expect((await alertsOf(h, 'payment_unexpected_checkout')).some((a) => a.detail.session === p.page.sessionId)).toBe(true);
  });
});

/** Waits until some session waits on an advisory lock in the harness's database. */
async function waitForAdvisoryWaiter(hh: PaymentsHarness): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await hh.t.pool.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`);
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no waiter on the advisory lock');
}
