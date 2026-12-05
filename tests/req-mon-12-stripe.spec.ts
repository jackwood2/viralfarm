// REQ-MON-12 and REQ-MON-14, the payment's side: a plan gives its creator PLAN_MONTHLY_CREDITS at the start of each
// billing month, the month starting when the plan's payment arrives (DECISIONS-PENDING 84: startBillingMonth trims plan
// credits to the cap, then grants, idempotent). tests/req-mon-12.spec.ts and req-mon-14.spec.ts (lib/credits) prove
// the balance's side; this file proves that lib/payments starts each month from Stripe's paid invoices, against the
// stand-in:
//   - the first invoice and each renewal start their month (the month of the plan line's period start, UTC), once;
//   - a renewal trims the plan credits to ROLLOVER_CAP_CREDITS and grants the new month; bought credits are untouched;
//   - an invoice of the wrong amount, currency, price or kind is raised, not granted;
//   - a second subscription's invoice for a month already started is raised, not granted twice;
//   - an invoice for a month before one already started (a notice resent late) is raised, never allowed to trim the
//     current month's credits.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { paymentsHarness, subscribe, renew, buyPack, balanceOf, alertsOf, at, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { balanceParts, charge } from '../lib/credits';
import { randomUUID } from 'node:crypto';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('mon12s')));
afterAll(async () => h?.close());

const grantsOf = async (creatorId: string) =>
  (await h.t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId])).rows.map((r) => r.billing_month);

describe('REQ-MON-12 / 14 each paid invoice starts its billing month', () => {
  it('first invoice, then two renewals: one grant a month, the plan credits trimmed to the cap at each turn, bought credits kept', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const p = await buyPack(h, creatorId, 'small');
    await h.deliver('checkout.session.completed', p.page.sessionId);
    // Spend a little: plan credits are spent first.
    await charge(h.t.pool, { creatorId, projectId: randomUUID(), kind: 'model', providerCostUsdMicros: 500 * 1_000, idempotencyKey: `t-${randomUUID()}` }, { env: h.env });
    expect(await balanceParts(h.t.pool, creatorId, { env: h.env })).toMatchObject({ planMicroCredits: 19_000 * CREDIT, boughtMicroCredits: 5_000 * CREDIT });

    const feb = renew(h, s.sub, '2027-02');
    expect((await h.deliver('invoice.paid', feb.id)).body.outcome).toBe('granted');
    // 19,000 plan credits trimmed to the 5,000 cap, then 20,000 granted; the 5,000 bought untouched.
    expect(await balanceParts(h.t.pool, creatorId, { env: h.env })).toMatchObject({ planMicroCredits: 25_000 * CREDIT, boughtMicroCredits: 5_000 * CREDIT });

    const mar = renew(h, s.sub, '2027-03');
    await h.deliver('invoice.paid', mar.id);
    await h.deliver('invoice.paid', mar.id); // a second notice for the same invoice
    await h.deliver('invoice.paid', feb.id); // and a late repeat of February's
    expect(await grantsOf(creatorId)).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(await balanceParts(h.t.pool, creatorId, { env: h.env })).toMatchObject({ planMicroCredits: 25_000 * CREDIT, boughtMicroCredits: 5_000 * CREDIT });
    const g = (await h.t.pool.query(`select source_id from payments_grants where creator_id = $1 and kind = 'plan_month' order by billing_month`, [creatorId])).rows.map((r) => r.source_id);
    expect(g).toEqual([s.inv.id, feb.id, mar.id]);
  });

  it('the billing month is the month the plan line\'s period starts in, in UTC', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-06');
    // A period starting 23:30 UTC on the last day of June belongs to June, whatever the server's time zone.
    const inv = h.stripe.invoices.get(s.inv.id)!;
    inv.lines.data[0].period.start = at('2027-06-30T23:30:00Z');
    await h.deliver('invoice.paid', s.inv.id);
    expect(await grantsOf(creatorId)).toEqual(['2027-06']);
  });

  it('a renewal of the wrong amount, currency or price, or an invoice of another kind, is raised and grants nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const bad = [
      renew(h, s.sub, '2027-02', { amountPaid: 1899 }),
      renew(h, s.sub, '2027-02', { currency: 'eur' }),
      renew(h, s.sub, '2027-02', { price: 'price_other' }),
    ];
    const upd = renew(h, s.sub, '2027-02');
    upd.billing_reason = 'subscription_threshold'; // REQ-MON-16: subscription_update is now an upgrade's invoice (tests/req-mon-16.spec.ts)
    const manual = h.stripe.addInvoice({ customer: s.customer, subscription: null, amountPaid: 1900, currency: 'usd', billingReason: 'manual', lines: [{ price: PLAN_PRICE, periodStart: at('2027-02-05'), periodEnd: at('2027-03-05') }] });
    for (const inv of [...bad, upd, manual]) expect((await h.deliver('invoice.paid', inv.id)).body.outcome).toBe('alerted');
    expect(await grantsOf(creatorId)).toEqual(['2027-01']);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const kinds = new Set((await alertsOf(h)).filter((a) => a.detail.creator === creatorId).map((a) => a.kind));
    expect([...kinds].sort()).toEqual(['payment_amount_mismatch', 'payment_unexpected_invoice', 'payment_unknown_price']);
  });

  it('a creator with two subscriptions: the second is cancelled at Stripe on its first notice; its invoice is raised, not granted', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    // A second subscription made on Stripe's side (our page refuses a second one), paid the same month.
    const sub2 = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: at('2027-01-20'), periodEnd: at('2027-02-20') });
    const inv2 = h.stripe.addInvoice({ customer: s.customer, subscription: sub2.id, amountPaid: 1900, currency: 'usd', lines: [{ price: PLAN_PRICE, periodStart: at('2027-01-20'), periodEnd: at('2027-02-20') }] });
    expect((await h.deliver('customer.subscription.created', sub2.id)).body.outcome).toBe('alerted');
    // Fix of docs/verification/day2-2026-12-05.md section 4 fault 1: a second subscription is cancelled at once.
    expect(h.stripe.subscriptions.get(sub2.id)!.status).toBe('canceled');
    expect((await h.deliver('invoice.paid', inv2.id)).body.outcome).toBe('alerted');
    expect(await grantsOf(creatorId)).toEqual(['2027-01']);
    const kinds = (await alertsOf(h)).filter((a) => a.detail.creator === creatorId).map((a) => a.kind);
    // Decision 117: the same plan, the first active and paid, the second newer: its payment is returned automatically.
    expect(kinds).toEqual(expect.arrayContaining(['payment_second_subscription', 'payment_duplicate_refunded']));
  });

  it('an invoice for a month before one already started is raised and trims nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    // January's notice is lost; February's arrives first and starts February.
    const feb = renew(h, s.sub, '2027-02');
    await h.deliver('invoice.paid', feb.id);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    // January's is resent much later: granting it now would turn December and trim February's credits to the cap.
    const d = await h.deliver('invoice.paid', s.inv.id);
    expect(d.body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    expect(await grantsOf(creatorId)).toEqual(['2027-02']);
    expect((await alertsOf(h, 'payment_late_invoice')).some((a) => a.detail.creator === creatorId && a.detail.billingMonth === '2027-01')).toBe(true);
  });

  it('a creator\'s two renewals handled at once (two months\' notices delivered together) start both months in order, once each', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const feb = renew(h, s.sub, '2027-02');
    await Promise.all([h.deliver('invoice.paid', feb.id), h.deliver('invoice.paid', feb.id), h.deliver('invoice.paid', feb.id)]);
    expect(await grantsOf(creatorId)).toEqual(['2027-01', '2027-02']);
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT);
  });
});
