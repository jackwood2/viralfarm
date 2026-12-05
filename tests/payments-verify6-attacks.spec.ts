// Verifier, day 2 (docs/verification/day2-2026-12-05.md, slice D): attacks on lib/payments (commit 9a61378).
// "FAULT (severity) ..." tests fail now and pass once the fault is fixed; "RISK ..." tests pass and pin down a
// behaviour the owner should know about; plain titles hold. Everything runs against the Stripe stand-in
// (tests/helpers/stripe-standin.ts) and a throwaway local Postgres database, never against Stripe itself.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import {
  paymentsHarness, subscribe, renew, buyPack, balanceOf, activePlanFlag, alertsOf, WHSEC, PLAN_PRICE, PAYMENTS_ENV, at,
  type PaymentsHarness,
} from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { createLedgerTestDb } from './helpers/ledger-db';
import {
  startPlanCheckout, startPackCheckout, signStripePayload, verifyStripeSignature, handleStripeEvent, SignatureError,
  createStripeWebhookHandler,
} from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('pv6d')));
afterAll(async () => h?.close());

const grantsOf = async (creatorId: string) =>
  (await h.t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId])).rows.map((r) => r.billing_month);

/** Plays Stripe after the creator paid an already opened plan page: a subscription and its paid first invoice. */
function payPlanPage(hh: PaymentsHarness, sessionId: string, day: string) {
  const session = hh.stripe.sessions.get(sessionId)!;
  const start = at(day);
  const sub = hh.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = hh.stripe.addInvoice({
    customer: session.customer, subscription: sub.id, amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create',
    lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }],
  });
  hh.stripe.completeSession(sessionId, { paymentStatus: 'paid', subscription: sub.id });
  return { sub, inv };
}

describe('payments, verify 6: paying twice for one plan', () => {
  // Was "FAULT (medium): two plan pages opened before either is paid (two tabs, a double click) both take a subscription;
  // the second charges every month and is only raised"; closed by e07c0b8 (docs/verification/web-and-fixes-2026-12-05.md).
  it('a second plan page while one is open expires the first at Stripe (or is refused)', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    let refused = false;
    let p2: Awaited<ReturnType<typeof startPlanCheckout>> | null = null;
    try {
      p2 = await startPlanCheckout(h.deps, { creatorId });
    } catch {
      refused = true;
    }
    const firstExpired = h.stripe.requests.some((r) => r.method === 'POST' && r.path === `/v1/checkout/sessions/${p1.sessionId}/expire`);
    if (p2 && !firstExpired) {
      // What happens today when the creator pays both: two subscriptions, both charged each month, one grant a month.
      const a = payPlanPage(h, p1.sessionId, '2027-01-05');
      const b = payPlanPage(h, p2.sessionId, '2027-01-05');
      for (const id of [a.inv.id, b.inv.id]) expect((await h.deliver('invoice.paid', id)).status).toBe(200);
      for (const id of [a.sub.id, b.sub.id]) expect((await h.deliver('customer.subscription.created', id)).status).toBe(200);
      const feb = [renew(h, a.sub, '2027-02'), renew(h, b.sub, '2027-02')];
      for (const inv of feb) expect((await h.deliver('invoice.paid', inv.id)).status).toBe(200);
      // Four payments of 1900 cents taken, two months granted; nothing cancelled the second subscription.
      expect(await grantsOf(creatorId)).toEqual(['2027-01', '2027-02']);
      expect(h.stripe.subscriptions.get(b.sub.id)!.status).toBe('active');
      const kinds = (await alertsOf(h)).filter((x) => x.detail.creator === creatorId).map((x) => x.kind);
      expect(kinds.filter((k) => k === 'payment_month_already_started')).toHaveLength(2);
    }
    expect(refused || firstExpired, 'a second plan page while one is open must be refused, or the first page expired at Stripe').toBe(true);
  });

  // Was "FAULT (low): a creator whose renewal failed (past_due) is offered a NEW subscription; when Stripe's retry of the
  // old one succeeds, both charge every month"; closed by e07c0b8 (docs/verification/web-and-fixes-2026-12-05.md).
  it('a creator whose renewal failed (past_due) is refused a new plan page (sent to the portal)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const febOld = renew(h, s.sub, '2027-02', { status: 'open' });
    h.stripe.subscriptions.get(s.sub.id)!.status = 'past_due';
    await h.deliver('invoice.payment_failed', febOld.id);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    let refused = false;
    try {
      const page = await startPlanCheckout(h.deps, { creatorId });
      // Today: the page opens. The creator pays it; Stripe's automatic retry of the old invoice then succeeds too.
      const n = payPlanPage(h, page.sessionId, '2027-02-12');
      expect((await h.deliver('invoice.paid', n.inv.id)).body.outcome).toBe('granted');
      h.stripe.subscriptions.get(s.sub.id)!.status = 'active';
      h.stripe.invoices.get(febOld.id)!.status = 'paid';
      expect((await h.deliver('invoice.paid', febOld.id)).body.outcome).toBe('alerted');
      expect(await grantsOf(creatorId)).toEqual(['2027-01', '2027-02']);
    } catch {
      refused = true;
    }
    expect(refused, 'a creator with a past_due plan is sent to the portal to pay it, not to a second subscription').toBe(true);
  });

  it('RISK: a creator who cancels and subscribes again within the same calendar month pays and receives no credits for that payment (raised, refund by hand)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-03');
    await h.deliver('invoice.paid', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    await h.deliver('customer.subscription.deleted', s.sub.id);
    const page = await startPlanCheckout(h.deps, { creatorId });
    const n = payPlanPage(h, page.sessionId, '2027-03-20');
    expect((await h.deliver('invoice.paid', n.inv.id)).body.outcome).toBe('alerted');
    expect(await grantsOf(creatorId)).toEqual(['2027-03']);
    expect((await alertsOf(h, 'payment_month_already_started')).some((a) => a.detail.creator === creatorId)).toBe(true);
  });
});

describe('payments, verify 6: the month and the plan', () => {
  it('FAULT (low): a creator whose plan has ended keeps every plan credit for ever (REQ-MON-14: no unused credit carries over without a paid plan); nothing turns their month', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    // The creator cancels in the portal; Stripe ends the subscription at the period's end and says so.
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    h.stripe.subscriptions.get(s.sub.id)!.canceled_at = at('2027-02-05');
    expect((await h.deliver('customer.subscription.deleted', s.sub.id)).status).toBe(200);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    // No scheduled task and no notice turns the month of a creator without a plan: the 20,000 plan credits stay.
    expect(await balanceOf(h, creatorId), 'plan credits of a creator whose plan ended should not carry over').toBe(0);
  });

  it('RISK: the plan\'s credits, its price and CREDITS_PER_USD are three settings nothing ties together; a pack\'s credits per dollar need not equal CREDITS_PER_USD, which the margin report uses', async () => {
    const env = { ...PAYMENTS_ENV, PLAN_MONTHLY_CREDITS: '50000', CREDITS_PER_USD: '1000', PLAN_PRICE_CENTS: '1900' };
    const hh = await paymentsHarness('pv6dset', { env });
    try {
      const creatorId = await hh.creator();
      const s = await subscribe(hh, creatorId, '2027-01');
      expect((await hh.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('granted');
      // $19 at 1,000 credits a dollar would be 19,000; 50,000 are granted and nothing is raised.
      expect(await balanceOf(hh, creatorId)).toBe(50_000 * CREDIT);
      expect((await alertsOf(hh)).filter((a) => a.detail.creator === creatorId)).toHaveLength(0);
      // The test's own 'large' pack: 25,000 credits for $20, 1,250 a dollar; accepted.
      const p = await buyPack(hh, creatorId, 'large');
      expect((await hh.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('granted');
    } finally {
      await hh.close();
    }
  });

  it('RISK: a refund of a PLAN invoice is raised without naming the month it paid for (the alert looks for a pack grant by payment id)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const ch = h.stripe.addCharge({ customer: s.customer, paymentIntent: 'pi_planinvoice_' + randomBytes(4).toString('hex'), amountRefunded: 1900 });
    expect((await h.deliver('charge.refunded', ch.id)).body.outcome).toBe('alerted');
    const a = (await alertsOf(h, 'payment_refunded')).find((x) => x.detail.charge === ch.id)!;
    expect(a.detail.creator).toBe(creatorId);
    expect(a.detail.grantedPack).toBeNull();
    expect(JSON.stringify(a.detail)).not.toContain(s.inv.id);
    // The 20,000 credits stay (by design: refunds by hand).
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});

describe('payments, verify 6: shapes the mutation run showed untested', () => {
  it('a plan invoice with a second line (the plan plus anything), or more lines than were returned, is raised and grants nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const inv = h.stripe.invoices.get(s.inv.id)!;
    inv.lines.data.push({ ...inv.lines.data[0], id: 'il_extra', pricing: { type: 'price_details', price_details: { price: 'price_pack_small_test', product: 'prod_y' } } });
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('alerted');
    inv.lines.data.pop();
    inv.lines.has_more = true;
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(0);
    expect((await alertsOf(h, 'payment_unknown_price')).filter((a) => a.detail.creator === creatorId)).toHaveLength(2);
  });

  it('a paid plan invoice whose subscription Stripe says belongs to another customer grants the payer but does not store that subscription as theirs', async () => {
    const a = await h.creator();
    const b = await h.creator();
    const sa = await subscribe(h, a, '2027-01');
    const sb = await subscribe(h, b, '2027-01');
    // A's invoice pointing at B's subscription (a forged object).
    h.stripe.invoices.get(sa.inv.id)!.parent.subscription_details.subscription = sb.sub.id;
    expect((await h.deliver('invoice.paid', sa.inv.id)).body.outcome).toBe('granted');
    const { rows } = await h.t.pool.query(`select creator_id from payments_subscriptions where stripe_subscription_id = $1`, [sb.sub.id]);
    expect(rows.map((r) => r.creator_id)).not.toContain(a);
    expect(await activePlanFlag(h, b)).toBe(false);
  });

  it('a pack page completed in subscription mode is raised and grants nothing', async () => {
    const creatorId = await h.creator();
    await h.deliver('invoice.paid', (await subscribe(h, creatorId, '2027-01')).inv.id);
    const p = await startPackCheckout(h.deps, { creatorId, packKey: 'small' });
    h.stripe.completeSession(p.sessionId, { paymentStatus: 'paid' });
    const sess = h.stripe.sessions.get(p.sessionId)!;
    sess.mode = 'subscription';
    sess.payment_intent = 'pi_v6mode' + randomBytes(4).toString('hex');
    expect((await h.deliver('checkout.session.completed', p.sessionId)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});

describe('payments, verify 6: whose payment', () => {
  it('a plan session opened for B whose subscription belongs to A\'s customer does not activate B; A\'s paid invoice grants A only', async () => {
    const a = await h.creator();
    const b = await h.creator();
    const sa = await subscribe(h, a, '2027-01');
    const pb = await startPlanCheckout(h.deps, { creatorId: b });
    // Stripe completes B's page with A's subscription (impossible at Stripe; a forged object).
    h.stripe.completeSession(pb.sessionId, { paymentStatus: 'paid', subscription: sa.sub.id });
    expect((await h.deliver('checkout.session.completed', pb.sessionId)).status).toBe(200);
    expect(await activePlanFlag(h, b)).toBe(false);
    await h.deliver('invoice.paid', sa.inv.id);
    expect(await balanceOf(h, a)).toBe(20_000 * CREDIT);
    expect(await balanceOf(h, b)).toBe(0);
  });

  it('a pack session whose metadata names another pack, another creator and a million credits grants the pack recorded when the page was opened', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const p = await buyPack(h, creatorId, 'small');
    const sess = h.stripe.sessions.get(p.page.sessionId)!;
    sess.metadata = { creator_id: '00000000-0000-0000-0000-000000000000', kind: 'pack', pack: 'large', credits: '1000000' };
    expect((await h.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe((20_000 + 5_000) * CREDIT);
  });

  it('a pack session completed with another customer than the one recorded is raised and grants nothing', async () => {
    const a = await h.creator();
    const b = await h.creator();
    for (const c of [a, b]) await h.deliver('invoice.paid', (await subscribe(h, c, '2027-01')).inv.id);
    const pa = await startPackCheckout(h.deps, { creatorId: a, packKey: 'large' });
    const custB = (await h.t.pool.query(`select stripe_customer_id from payments_customers where creator_id = $1`, [b])).rows[0].stripe_customer_id;
    h.stripe.completeSession(pa.sessionId, { paymentStatus: 'paid' });
    h.stripe.sessions.get(pa.sessionId)!.customer = custB;
    expect((await h.deliver('checkout.session.completed', pa.sessionId)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, a)).toBe(20_000 * CREDIT);
    expect(await balanceOf(h, b)).toBe(20_000 * CREDIT);
  });

  it('a pack paid in another currency, at another amount or with quantity two is raised; the same payment through completed and async_succeeded, twenty at once, grants once', async () => {
    const creatorId = await h.creator();
    await h.deliver('invoice.paid', (await subscribe(h, creatorId, '2027-01')).inv.id);
    const bad = [
      (id: string) => h.stripe.completeSession(id, { paymentStatus: 'paid', currency: 'eur' }),
      (id: string) => h.stripe.completeSession(id, { paymentStatus: 'paid', amountTotal: 499 }),
      (id: string) => {
        const s = h.stripe.completeSession(id, { paymentStatus: 'paid', amountTotal: 1000 });
        s.line_items.data[0].quantity = 2;
        return s;
      },
    ];
    for (const f of bad) {
      const p = await startPackCheckout(h.deps, { creatorId, packKey: 'small' });
      f(p.sessionId);
      expect((await h.deliver('checkout.session.completed', p.sessionId)).body.outcome).toBe('alerted');
    }
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const p = await buyPack(h, creatorId, 'small');
    const rs = await Promise.all(
      Array.from({ length: 20 }, (_, i) => h.deliver(i % 2 ? 'checkout.session.async_payment_succeeded' : 'checkout.session.completed', p.page.sessionId)),
    );
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.outcome === 'granted')).toHaveLength(1);
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT);
  });
});

describe('payments, verify 6: the signature and the body', () => {
  const now = () => Math.floor(Date.now() / 1000);

  it('refuses an old valid notice replayed after the tolerance, a v1 computed for another timestamp, an upper-case signature and two Stripe-Signature headers', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const body = JSON.stringify({ id: 'evt_v6replay' + randomBytes(4).toString('hex'), object: 'event', type: 'invoice.paid', livemode: false, data: { object: { id: s.inv.id } } });
    const old = signStripePayload(body, WHSEC, now() - 301);
    expect((await h.post(body, { 'stripe-signature': old })).status).toBe(400);
    const sigOther = signStripePayload(body, WHSEC, now() - 5).split(',')[1];
    expect((await h.post(body, { 'stripe-signature': `t=${now()},${sigOther}` })).status).toBe(400);
    const fresh = signStripePayload(body, WHSEC);
    expect((await h.post(body, { 'stripe-signature': fresh.replace(/v1=([0-9a-f]+)/, (_m, x: string) => `v1=${x.toUpperCase()}`) })).status).toBe(400);
    // Two headers: Node joins them with ", ", giving two timestamps: malformed.
    const r = await fetch(h.webhookUrl, { method: 'POST', headers: [['stripe-signature', fresh], ['stripe-signature', fresh]], body });
    expect(r.status).toBe(400);
    expect(await balanceOf(h, creatorId)).toBe(0);
    // The same notice, correctly signed: granted; the same again within the tolerance: nothing.
    expect((await h.post(body, { 'stripe-signature': fresh })).body.outcome).toBe('granted');
    expect((await h.post(body, { 'stripe-signature': signStripePayload(body, WHSEC) })).body.outcome).toBe('duplicate_event');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('a header of 300 wrong v1 entries and one right one is accepted quickly; 300 wrong ones are refused', () => {
    const body = Buffer.from('{"x":1}');
    const t = now();
    const good = signStripePayload(body, WHSEC, t).split(',')[1];
    const junk = Array.from({ length: 300 }, () => `v1=${randomBytes(32).toString('hex')}`).join(',');
    const t0 = performance.now();
    expect(verifyStripeSignature(body, `t=${t},${junk},${good}`, WHSEC)).toBe(t);
    expect(() => verifyStripeSignature(body, `t=${t},${junk}`, WHSEC)).toThrow(SignatureError);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('the compare is constant-time in the matching prefix (crypto.timingSafeEqual on equal-length buffers; the time does not grow with a longer correct prefix)', () => {
    const body = Buffer.from('{"timing":1}');
    const t = now();
    const good = /v1=([0-9a-f]{64})/.exec(signStripePayload(body, WHSEC, t))![1];
    const wrongAt = (i: number) => good.slice(0, i) + (good[i] === '0' ? '1' : '0') + good.slice(i + 1);
    const time = (sig: string) => {
      const n = 4000;
      const t0 = process.hrtime.bigint();
      for (let k = 0; k < n; k++) {
        try {
          verifyStripeSignature(body, `t=${t},v1=${sig}`, WHSEC);
        } catch {
          /* refused */
        }
      }
      return Number(process.hrtime.bigint() - t0) / n;
    };
    time(wrongAt(0)); // warm up
    const early = Math.min(time(wrongAt(0)), time(wrongAt(0)), time(wrongAt(0)));
    const late = Math.min(time(wrongAt(63)), time(wrongAt(63)), time(wrongAt(63)));
    // The HMAC dominates; a prefix-dependent compare would not show at this scale anyway, so this only guards a gross change.
    expect(Math.abs(late - early) / early).toBeLessThan(0.5);
  });

  it('a body of exactly the limit is read; one byte more is 413; a Connect event and a live-mode event are refused with nothing granted', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const pad = (n: number) => {
      const base = { id: 'evt_v6big' + randomBytes(4).toString('hex'), object: 'event', type: 'invoice.paid', livemode: false, data: { object: { id: s.inv.id } }, pad: '' };
      const len = Buffer.byteLength(JSON.stringify(base));
      base.pad = 'x'.repeat(n - len);
      return JSON.stringify(base);
    };
    const atLimit = pad(1024 * 1024);
    expect(Buffer.byteLength(atLimit)).toBe(1024 * 1024);
    expect((await h.post(atLimit, { 'stripe-signature': signStripePayload(atLimit, WHSEC) })).body.outcome).toBe('granted');
    const over = pad(1024 * 1024 + 1);
    expect((await h.post(over, { 'stripe-signature': signStripePayload(over, WHSEC) })).status).toBe(413);
    const s2 = await subscribe(h, await h.creator(), '2027-01');
    expect((await h.deliver('invoice.paid', s2.inv.id, { account: '' })).status).toBe(400);
    expect((await h.deliver('invoice.paid', s2.inv.id, { livemode: true })).status).toBe(400);
  });

  it('RISK: handleStripeEvent, exported for servers that check the signature themselves, does not refuse a Connect event (only the http handler checks `account`)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-06');
    const r = await handleStripeEvent(h.webhookDeps, { id: 'evt_v6connect' + randomBytes(4).toString('hex'), object: 'event', type: 'invoice.paid', livemode: false, account: 'acct_other', data: { object: { id: s.inv.id } } });
    expect(r.outcome).toBe('granted');
  });

  it('RISK: an object Stripe answers 404 for (a moment of lag at Stripe, or a test object gone) is recorded as handled: the paid notice is never acted on again, only raised', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const inv = h.stripe.invoices.get(s.inv.id)!;
    h.stripe.invoices.delete(s.inv.id);
    const d = await h.deliver('invoice.paid', s.inv.id);
    expect(d.body.outcome).toBe('alerted');
    h.stripe.invoices.set(s.inv.id, inv);
    expect((await h.deliver('invoice.paid', s.inv.id, { eventId: d.eventId })).body.outcome).toBe('duplicate_event');
    expect(await balanceOf(h, creatorId)).toBe(0);
    expect((await alertsOf(h, 'payment_unknown_object')).some((a) => a.detail.invoice === s.inv.id)).toBe(true);
  });
});

describe('payments, verify 6: database roles', () => {
  // Was "FAULT (low): with a login that may only become service_role (as Supabase's own API login does), every notice
  // fails: four reads run on the pool before `set role`"; closed by e07c0b8 (docs/verification/web-and-fixes-2026-12-05.md).
  it('with a login that may only become service_role (as Supabase\'s own API login does), a paid notice is granted', async () => {
    const t = await createLedgerTestDb('pv6drole');
    const role = `vf_v6d_login_${process.pid}`;
    const pass = randomBytes(12).toString('hex');
    const admin = new pg.Client({ connectionString: t.url });
    admin.on('error', () => {});
    await admin.connect();
    let pool: pg.Pool | null = null;
    let server: import('node:http').Server | null = null;
    try {
      await admin.query(`create role ${role} login noinherit password '${pass}'`);
      await admin.query(`grant service_role to ${role}`);
      const u = new URL(t.url);
      u.username = role;
      u.password = pass;
      pool = new pg.Pool({ connectionString: u.toString(), max: 5 });
      pool.on('error', () => {});
      // The creator and its paid plan, as the server's other code (running as the owner) would have left them.
      const hh = h; // the Stripe stand-in of the shared harness plays Stripe
      const { newCreator } = await import('./helpers/credits-db');
      const { creatorId } = await newCreator(t.pool);
      const cust = 'cus_v6role' + randomBytes(4).toString('hex');
      await t.pool.query(`insert into payments_customers (creator_id, stripe_customer_id) values ($1, $2)`, [creatorId, cust]);
      const sub = hh.stripe.addSubscription({ customer: cust, priceId: PLAN_PRICE, periodStart: at('2027-01-05'), periodEnd: at('2027-02-05') });
      const inv = hh.stripe.addInvoice({ customer: cust, subscription: sub.id, amountPaid: 1900, currency: 'usd', lines: [{ price: PLAN_PRICE, periodStart: at('2027-01-05'), periodEnd: at('2027-02-05') }] });
      const logs: string[] = [];
      const http = await import('node:http');
      server = http.createServer(createStripeWebhookHandler({ pool, stripe: hh.client, env: hh.env, dbRole: 'service_role', log: (l) => logs.push(l) }));
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/`;
      const body = JSON.stringify({ id: 'evt_v6role' + randomBytes(4).toString('hex'), object: 'event', type: 'invoice.paid', livemode: false, data: { object: { id: inv.id } } });
      const r = await fetch(url, { method: 'POST', headers: { 'stripe-signature': signStripePayload(body, WHSEC) }, body });
      const out = await r.json();
      // The same login inside `set local role service_role` can do everything (req-mon-08 shows the grants suffice).
      const c = await pool.connect();
      try {
        await c.query('begin');
        await c.query('set local role service_role');
        await c.query('select 1 from public.payments_events limit 1');
        await c.query('rollback');
        await expect(c.query('select 1 from public.payments_events limit 1')).rejects.toMatchObject({ code: '42501' });
      } finally {
        c.release();
      }
      expect({ status: r.status, out }, `receiver log: ${logs.join(' | ').slice(0, 300)}`).toMatchObject({ status: 200, out: { outcome: 'granted' } });
    } finally {
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
      await pool?.end();
      await admin.end().catch(() => {});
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

  it('with Supabase\'s current default privileges: anon reads and writes nothing of payments; a creator reads only their own plan\'s four columns; nobody but the server writes', async () => {
    const t = await createLedgerTestDb('pv6dprivs', { supabaseDefaults: 'current' });
    try {
      const { newCreator } = await import('./helpers/credits-db');
      const a = await newCreator(t.pool);
      const b = await newCreator(t.pool);
      for (const [c, cust, sub] of [[a, 'cus_a1', 'sub_a1'], [b, 'cus_b1', 'sub_b1']] as const) {
        await t.pool.query(`insert into payments_customers (creator_id, stripe_customer_id) values ($1, $2)`, [c.creatorId, cust]);
        await t.pool.query(`insert into payments_subscriptions (stripe_subscription_id, creator_id, stripe_customer_id, status, fetched_at) values ($1, $2, $3, 'active', now())`, [sub, c.creatorId, cust]);
        await t.pool.query(`insert into payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, price_id, amount_cents, currency, had_paid_plan) values ($1, $2, $3, 'plan', 'price_x', 1900, 'usd', false)`, [`cs_${cust}`, c.creatorId, cust]);
      }
      await t.pool.query(`insert into payments_events (event_id, type, livemode, outcome) values ('evt_x', 'x', false, 'ignored')`);
      const tables = ['payments_customers', 'payments_checkouts', 'payments_subscriptions', 'payments_events', 'payments_grants', 'creator_plans'];
      const c = await t.connect();
      const tryAs = async (role: string, sub: string | null, sql: string, params: unknown[] = []) => {
        await c.query('begin');
        try {
          await c.query(`set local role ${role}`);
          if (sub) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub]);
          return { ok: true as const, rows: (await c.query(sql, params)).rows };
        } catch (e) {
          return { ok: false as const, code: (e as { code?: string }).code };
        } finally {
          await c.query('rollback');
        }
      };
      try {
        for (const tb of tables) {
          expect(await tryAs('anon', null, `select * from ${tb}`), `anon select ${tb}`).toMatchObject({ ok: false, code: '42501' });
          if (tb !== 'creator_plans') {
            expect((await tryAs('anon', null, `delete from ${tb}`)).ok, `anon delete ${tb}`).toBe(false);
            expect((await tryAs('authenticated', a.userId, `delete from ${tb}`)).ok, `authenticated delete ${tb}`).toBe(false);
          }
        }
        for (const tb of ['payments_customers', 'payments_checkouts', 'payments_events', 'payments_grants']) {
          expect(await tryAs('authenticated', a.userId, `select * from ${tb}`), tb).toMatchObject({ ok: false, code: '42501' });
        }
        const own = await tryAs('authenticated', a.userId, `select * from creator_plans`);
        expect(own).toMatchObject({ ok: true });
        expect((own as { rows: any[] }).rows.map((r) => r.creator_id)).toEqual([a.creatorId]);
        expect(await tryAs('authenticated', a.userId, `select stripe_customer_id from payments_subscriptions`)).toMatchObject({ ok: false, code: '42501' });
        expect(await tryAs('authenticated', a.userId, `update payments_subscriptions set status = 'active' where creator_id = $1`, [a.creatorId])).toMatchObject({ ok: false, code: '42501' });
        expect(await tryAs('authenticated', a.userId, `insert into payments_subscriptions (stripe_subscription_id, creator_id, stripe_customer_id, status, fetched_at) values ('sub_forged', $1, 'cus_a1', 'active', now())`, [a.creatorId])).toMatchObject({ ok: false, code: '42501' });
        expect(await tryAs('authenticated', a.userId, `update creators set has_active_plan = true where id = $1`, [a.creatorId])).toMatchObject({ ok: false });
        expect(await tryAs('authenticated', a.userId, `select payments_private.refuse_change()`)).toMatchObject({ ok: false });
        // service_role (the server) reads all and appends; it cannot rewrite the record.
        expect(await tryAs('service_role', null, `select count(*)::int as n from payments_subscriptions`)).toMatchObject({ ok: true, rows: [{ n: 2 }] });
        expect(await tryAs('service_role', null, `update payments_events set outcome = 'granted'`)).toMatchObject({ ok: false });
        expect(await tryAs('service_role', null, `delete from payments_subscriptions`)).toMatchObject({ ok: false, code: '42501' });
      } finally {
        await c.end();
      }
    } finally {
      await t.drop();
    }
  });
});
