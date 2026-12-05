// Decision 117 (DECISIONS-PENDING, 2026-12-05; REQ-MON-07): a duplicate payment for the SAME plan is never granted, and
// the SECOND payment is returned automatically through Stripe, but ONLY when it is certain which is the duplicate: the
// same creator, the same plan, an earlier subscription that is active and paid, and the refunded payment is the invoice
// of the NEWER subscription, the one we cancelled. In any other case (the order uncertain, the first not paid,
// different plans, the refund request failing) nothing is refunded and a person is alerted. Idempotent against the
// notice arriving twice; an alert in every case says what was done.
//
// Stripe (read 2026-12-05): docs.stripe.com/api/refunds/create ("When you create a new refund, you must specify a
// Charge or a PaymentIntent object"; reason `duplicate`; "Once entirely refunded, a charge can't be refunded again");
// docs.stripe.com/api/invoice-payment/list (GET /v1/invoice_payments?invoice=..., `payment.payment_intent`);
// docs.stripe.com/api/invoices/list (`subscription`, `status=paid`). Played by the stand-in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { paymentsHarness, subscribe, balanceOf, alertsOf, at, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';

const PRO_PRICE = 'price_pro_dup_test';
let h: PaymentsHarness;
let multi: PaymentsHarness;
beforeAll(async () => {
  h = await paymentsHarness('pdupref');
  multi = await paymentsHarness('pdupref2', { env: {
    PLANS: JSON.stringify([
      { key: 'basic', priceId: PLAN_PRICE, priceCents: 1900, currency: 'usd', monthlyCredits: 20_000, rolloverCapCredits: 5_000, planEndKeepCredits: 0 },
      { key: 'pro', priceId: PRO_PRICE, priceCents: 4900, currency: 'usd', monthlyCredits: 60_000, rolloverCapCredits: 15_000, planEndKeepCredits: 0 },
    ]),
    STRIPE_PLAN_PRICE_ID: '', PLAN_PRICE_CENTS: '', PLAN_CURRENCY: '',
  } });
  multi.stripe.addPrice({ id: PRO_PRICE, unit_amount: 4900, currency: 'usd', recurring: true });
});
afterAll(async () => { await h?.close(); await multi?.close(); });

/** Stripe holds a second subscription of the customer (made later), with its own paid first invoice. */
function secondSubscription(hh: PaymentsHarness, customer: string, o: { price?: string; cents?: number; status?: string; created?: number } = {}) {
  const start = at('2027-01-20');
  const sub = hh.stripe.addSubscription({ customer, priceId: o.price ?? PLAN_PRICE, status: o.status ?? 'active', periodStart: start, periodEnd: start + 30 * 86400, created: o.created });
  const inv = hh.stripe.addInvoice({ customer, subscription: sub.id, amountPaid: o.cents ?? 1900, currency: 'usd', billingReason: 'subscription_create', lines: [{ price: o.price ?? PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }] });
  return { sub, inv };
}
const refundsFor = (hh: PaymentsHarness, invoiceId: string) => [...hh.stripe.refunds.values()].filter((r) => r.metadata?.invoice === invoiceId);
const alertFor = async (hh: PaymentsHarness, invoiceId: string) => (await alertsOf(hh)).filter((a) => a.detail.invoice === invoiceId && /^payment_duplicate/.test(a.kind));

describe('a second payment for the same plan', () => {
  it('certain: the newer subscription is cancelled, its payment refunded through Stripe (reason duplicate), nothing granted, the team told', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('granted');
    const d = secondSubscription(h, s.customer);
    const r = await h.deliver('invoice.paid', d.inv.id);
    expect(r.status).toBe(200);
    expect(h.stripe.subscriptions.get(d.sub.id)!.status).toBe('canceled');
    const refunds = refundsFor(h, d.inv.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ amount: 1900, currency: 'usd', reason: 'duplicate', status: 'succeeded' });
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const a = await alertFor(h, d.inv.id);
    expect(a.map((x) => x.kind)).toEqual(['payment_duplicate_refunded']);
    expect(a[0].detail).toMatchObject({ creator: creatorId, refund: refunds[0].id, paid: 1900, currency: 'usd', keeper: s.sub.id, subscription: d.sub.id });

    // The notice again (the same event, and another event for the same invoice): no second refund, nothing granted.
    expect((await h.deliver('invoice.paid', d.inv.id, { eventId: r.eventId })).body.outcome).toBe('duplicate_event');
    expect((await h.deliver('invoice.paid', d.inv.id, { eventId: `evt_${randomBytes(8).toString('hex')}` })).status).toBe(200);
    expect(refundsFor(h, d.inv.id)).toHaveLength(1);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const again = await alertFor(h, d.inv.id);
    expect(again.at(-1).kind).toBe('payment_duplicate_refunded');
    expect(again.at(-1).detail.already).toBe(true);
  });

  it('the first subscription not paid: nothing refunded, a person told why', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01', { invoiceStatus: 'open' }); // the first one's invoice is not paid
    const d = secondSubscription(h, s.customer);
    await h.deliver('invoice.paid', d.inv.id);
    expect(h.stripe.subscriptions.get(d.sub.id)!.status).toBe('canceled');
    expect(refundsFor(h, d.inv.id)).toEqual([]);
    const a = await alertFor(h, d.inv.id);
    expect(a.map((x) => x.kind)).toEqual(['payment_duplicate_subscription_paid']);
    expect(a[0].detail.refund).toBe(null);
    expect(a[0].detail.notRefunded).toMatch(/not paid/);
  });

  it('the order uncertain (the cancelled one is the OLDER subscription): nothing refunded, a person told', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    // A subscription made BEFORE the kept one, still incomplete: the receiver keeps the active one and cancels this one.
    const older = secondSubscription(h, s.customer, { status: 'incomplete', created: h.stripe.subscriptions.get(s.sub.id)!.created - 100 });
    h.stripe.invoices.get(older.inv.id)!.status = 'paid'; // its payment went through after all
    await h.deliver('invoice.paid', older.inv.id);
    expect(refundsFor(h, older.inv.id)).toEqual([]);
    expect((await alertFor(h, older.inv.id)).map((x) => [x.kind, x.detail.notRefunded])).toEqual([['payment_duplicate_subscription_paid', expect.stringMatching(/not newer/)]]);
  });

  it('the refund request fails at Stripe: nothing refunded, a person told; the notice is still handled', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const d = secondSubscription(h, s.customer);
    h.stripe.failRefunds = 500;
    try {
      expect((await h.deliver('invoice.paid', d.inv.id)).status).toBe(200);
    } finally { h.stripe.failRefunds = null; }
    expect(refundsFor(h, d.inv.id)).toEqual([]);
    const a = await alertFor(h, d.inv.id);
    expect(a.map((x) => x.kind)).toEqual(['payment_duplicate_subscription_paid']);
    expect(a[0].detail.notRefunded).toMatch(/refund request failed/);
  });
});

describe('a second payment for a DIFFERENT plan: a plan change, not built', () => {
  it('cancelled and not granted as before, nothing refunded, a person told', async () => {
    const creatorId = await multi.creator();
    const page = await (await import('../lib/payments')).startPlanCheckout(multi.deps, { creatorId, planKey: 'basic' });
    const session = multi.stripe.sessions.get(page.sessionId)!;
    const start = at('2027-01-05');
    const a = multi.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    const ai = multi.stripe.addInvoice({ customer: session.customer, subscription: a.id, amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create', lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }] });
    multi.stripe.completeSession(page.sessionId, { paymentStatus: 'paid', subscription: a.id });
    await multi.deliver('invoice.paid', ai.id);
    const d = secondSubscription(multi, session.customer, { price: PRO_PRICE, cents: 4900 });
    await multi.deliver('invoice.paid', d.inv.id);
    expect(multi.stripe.subscriptions.get(d.sub.id)!.status).toBe('canceled');
    expect(refundsFor(multi, d.inv.id)).toEqual([]);
    expect((await alertFor(multi, d.inv.id)).map((x) => [x.kind, x.detail.notRefunded])).toEqual([['payment_duplicate_subscription_paid', expect.stringMatching(/different plan/)]]);
    expect(await balanceOf(multi, creatorId)).toBe(20_000 * CREDIT);
  });
});
