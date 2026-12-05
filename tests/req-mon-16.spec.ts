// REQ-MON-16 (decision 106, "let's just copy 11 labs"): changing plan.
//
// RTM: an upgrade charges the new plan in full, starts a new month that day, keeps the credits held and adds the new
// plan's; a downgrade changes nothing until the paid month ends, then trims to the new plan's cap and grants on the first
// payment; at no moment are two plans active; a second change replaces the first; every grant comes from a paid invoice
// for a configured plan.
//
// Against the Stripe stand-in (tests/helpers/stripe-standin.ts: a subscription update replaces the item's price; with
// billing_cycle_anchor[type]=now it makes a subscription_update invoice for the new price in full, as measured in test
// mode) and a throwaway Postgres. The same flows against Stripe's real test mode: tests/req-mon-16-stripe-test-mode.spec.ts.
// Every value is a test value.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { changePlan, planFor } from '../lib/payments';
import { balanceParts } from '../lib/credits';
import { paymentsHarness, balanceOf, alertsOf, at, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';

const PRO_PRICE = 'price_pro_test';
const MAX_PRICE = 'price_max_test';
const ODD_PRICE = 'price_not_a_plan_test';
const PLANS = [
  { key: 'basic', priceId: PLAN_PRICE, priceCents: 1900, currency: 'usd', monthlyCredits: 20_000, rolloverCapCredits: 5_000, planEndKeepCredits: 0 },
  { key: 'pro', priceId: PRO_PRICE, priceCents: 4900, currency: 'usd', monthlyCredits: 60_000, rolloverCapCredits: 15_000, planEndKeepCredits: 0 },
  { key: 'max', priceId: MAX_PRICE, priceCents: 9900, currency: 'usd', monthlyCredits: 150_000, rolloverCapCredits: 30_000, planEndKeepCredits: 0 },
];
const LIST_ENV = { PLANS: JSON.stringify(PLANS), STRIPE_PLAN_PRICE_ID: '', PLAN_PRICE_CENTS: '', PLAN_CURRENCY: '', PLAN_MONTHLY_CREDITS: '', ROLLOVER_CAP_CREDITS: '' };
const CENTS: Record<string, number> = { [PLAN_PRICE]: 1900, [PRO_PRICE]: 4900, [MAX_PRICE]: 9900, [ODD_PRICE]: 3000 };

let h: PaymentsHarness;
beforeAll(async () => {
  h = await paymentsHarness('mon16', { env: LIST_ENV });
  h.stripe.addPrice({ id: PRO_PRICE, unit_amount: 4900, currency: 'usd', recurring: true });
  h.stripe.addPrice({ id: MAX_PRICE, unit_amount: 9900, currency: 'usd', recurring: true });
  h.stripe.addPrice({ id: ODD_PRICE, unit_amount: 3000, currency: 'usd', recurring: true });
});
afterAll(async () => h?.close());

/** A creator who subscribed to `price` on `day` (the first invoice paid, its notice delivered and granted). */
async function onPlan(price: string, day: string) {
  const creatorId = await h.creator();
  const { ensureCustomer } = await import('../lib/payments');
  const customer = await ensureCustomer(h.deps, creatorId);
  const start = at(day);
  const sub = h.stripe.addSubscription({ customer, priceId: price, periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = h.stripe.addInvoice({ customer, subscription: sub.id, amountPaid: CENTS[price], currency: 'usd', billingReason: 'subscription_create', lines: [{ price, periodStart: start, periodEnd: start + 30 * 86400 }] });
  expect((await h.deliver('invoice.paid', inv.id)).body.outcome).toBe('granted');
  expect((await h.deliver('customer.subscription.updated', sub.id)).status).toBe(200);
  return { creatorId, customer, sub };
}

/** Stripe renews the subscription at its period's end at the item's CURRENT price (as Stripe does). */
function renewAtEnd(sub: { id: string }) {
  const s = h.stripe.subscriptions.get(sub.id)!;
  const item = s.items.data[0];
  const start = item.current_period_end;
  item.current_period_start = start;
  item.current_period_end = start + 30 * 86400;
  const price = item.price.id;
  return h.stripe.addInvoice({ customer: s.customer, subscription: s.id, amountPaid: CENTS[price], currency: 'usd', billingReason: 'subscription_cycle', lines: [{ price, periodStart: start, periodEnd: start + 30 * 86400 }] });
}

const liveSubs = (customer: string) => [...h.stripe.subscriptions.values()].filter((s) => s.customer === customer && s.status !== 'canceled');
const kinds = async (creatorId: string) => (await h.t.pool.query(`select kind, micro_credits::bigint::text as m from credit_entries where creator_id = $1 order by id`, [creatorId])).rows.map((r) => `${r.kind}:${Number(r.m) / CREDIT}`);

describe('REQ-MON-16: an upgrade', () => {
  it('charges the new plan in full now, starts a new month that day, keeps the credits held and adds the new plan\'s', async () => {
    const { creatorId, customer, sub } = await onPlan(PLAN_PRICE, '2027-01-05');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    h.stripe.nowSeconds = at('2027-01-20');
    const r = await changePlan(h.deps, { creatorId, planKey: 'pro' });
    expect(r).toMatchObject({ kind: 'upgrade', from: 'basic', to: 'pro', payment: 'paid' });
    // One request: the one item's price, the billing cycle reset now, no proration (the full price), pending if unpaid.
    const u = h.stripe.updates.filter((x) => x.subscription === sub.id).at(-1)!;
    expect(Object.fromEntries(u.form)).toMatchObject({
      'items[0][price]': PRO_PRICE, 'billing_cycle_anchor[type]': 'now', proration_behavior: 'none', payment_behavior: 'pending_if_incomplete',
    });
    // Stripe's side: one live subscription, on pro, a new period from today, and one invoice for 49.00 in full.
    expect(liveSubs(customer)).toHaveLength(1);
    const item = h.stripe.subscriptions.get(sub.id)!.items.data[0];
    expect([item.price.id, item.current_period_start]).toEqual([PRO_PRICE, at('2027-01-20')]);
    const inv = h.stripe.invoices.get(h.stripe.subscriptions.get(sub.id)!.latest_invoice)!;
    expect(inv).toMatchObject({ billing_reason: 'subscription_update', amount_paid: 4900, status: 'paid' });
    // The notice grants: 20,000 held kept (no trim to basic's 5,000 cap), pro's 60,000 added.
    const d = await h.deliver('invoice.paid', inv.id);
    expect(d.body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe(80_000 * CREDIT);
    expect((await balanceParts(h.t.pool, creatorId, { env: h.env })).planMicroCredits).toBe(80_000 * CREDIT);
    expect(await kinds(creatorId)).toEqual(['rollover_expiry:0', 'plan_grant:20000', 'plan_change:60000']); // the first month turns the month before (nothing)
    const g = await h.t.pool.query(`select kind, price_id, billing_month from payments_grants where source_id = $1`, [inv.id]);
    expect(g.rows[0]).toEqual({ kind: 'plan_change', price_id: PRO_PRICE, billing_month: null });
    // Repeated: once. The same invoice under another event id: once.
    expect((await h.deliver('invoice.paid', inv.id, { eventId: d.eventId })).body.outcome).toBe('duplicate_event');
    expect((await h.deliver('invoice.paid', inv.id)).body.outcome).toBe('duplicate_payment');
    expect(await balanceOf(h, creatorId)).toBe(80_000 * CREDIT);
    // The new plan's next month (a month after the upgrade): the turn trims to PRO's cap, then grants pro's month.
    await h.deliver('customer.subscription.updated', sub.id);
    expect(await planFor(h.t.pool, creatorId, { env: h.env })).toMatchObject({ active: true, planKey: 'pro', paidPlanKey: null, changesAt: null });
    const next = renewAtEnd(sub);
    expect((await h.deliver('invoice.paid', next.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe((15_000 + 60_000) * CREDIT);
  });

  it('an upgrade whose payment fails changes nothing: the plan stays, nothing is granted, the open invoice grants nothing', async () => {
    const { creatorId, customer, sub } = await onPlan(PLAN_PRICE, '2027-03-05');
    h.stripe.declineUpgrades = true;
    try {
      const r = await changePlan(h.deps, { creatorId, planKey: 'pro' });
      expect(r).toMatchObject({ kind: 'upgrade', payment: 'payment_pending' });
    } finally {
      h.stripe.declineUpgrades = false;
    }
    const s = h.stripe.subscriptions.get(sub.id)!;
    expect(s.items.data[0].price.id).toBe(PLAN_PRICE);
    expect(s.pending_update).toBeTruthy();
    expect(liveSubs(customer)).toHaveLength(1);
    const open = h.stripe.invoices.get(s.latest_invoice)!;
    expect((await h.deliver('invoice.paid', open.id)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});

describe('REQ-MON-16: a downgrade', () => {
  it('changes nothing until the paid month ends; then trims to the NEW plan\'s cap and grants on its first payment', async () => {
    const { creatorId, customer, sub } = await onPlan(PRO_PRICE, '2027-04-05');
    expect(await balanceOf(h, creatorId)).toBe(60_000 * CREDIT);
    const invoicesBefore = h.stripe.invoices.size;
    const r = await changePlan(h.deps, { creatorId, planKey: 'basic' });
    expect(r).toMatchObject({ kind: 'downgrade', from: 'pro', to: 'basic' });
    expect(r.takesEffectAt?.getTime()).toBe((at('2027-04-05') + 30 * 86400) * 1000);
    // No invoice, no charge, no new period; the item's price waits as the renewal's price; one live subscription.
    expect(h.stripe.invoices.size).toBe(invoicesBefore);
    const u = h.stripe.updates.filter((x) => x.subscription === sub.id).at(-1)!;
    expect(u.form.get('billing_cycle_anchor[type]')).toBeNull();
    expect(u.form.get('proration_behavior')).toBe('none');
    expect(h.stripe.subscriptions.get(sub.id)!.items.data[0].current_period_start).toBe(at('2027-04-05'));
    expect(liveSubs(customer)).toHaveLength(1);
    // Until then nothing changes for the creator: the balance, and the page says pro until the date, then basic.
    await h.deliver('customer.subscription.updated', sub.id);
    expect(await balanceOf(h, creatorId)).toBe(60_000 * CREDIT);
    const p = await planFor(h.t.pool, creatorId, { env: h.env });
    expect(p).toMatchObject({ active: true, planKey: 'basic', paidPlanKey: 'pro' });
    expect(p.changesAt?.getTime()).toBe((at('2027-04-05') + 30 * 86400) * 1000);
    // The month paid for ends: Stripe's renewal at the cheaper price; the turn trims to basic's 5,000, basic's 20,000 added.
    const renewal = renewAtEnd(sub);
    expect(h.stripe.invoices.get(renewal.id)!.amount_paid).toBe(1900);
    expect((await h.deliver('invoice.paid', renewal.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe((5_000 + 20_000) * CREDIT);
    expect((await planFor(h.t.pool, creatorId, { env: h.env })).paidPlanKey).toBeNull();
  });

  it('a second change before the first took effect replaces it: back to the paid plan cancels the downgrade, nothing charged', async () => {
    const { creatorId, customer, sub } = await onPlan(PRO_PRICE, '2027-05-05');
    await changePlan(h.deps, { creatorId, planKey: 'basic' });
    const invoicesBefore = h.stripe.invoices.size;
    expect(await changePlan(h.deps, { creatorId, planKey: 'pro' })).toMatchObject({ kind: 'downgrade_cancelled', from: 'pro', to: 'pro' });
    expect(h.stripe.invoices.size).toBe(invoicesBefore);
    expect(h.stripe.subscriptions.get(sub.id)!.items.data[0].price.id).toBe(PRO_PRICE);
    expect(await changePlan(h.deps, { creatorId, planKey: 'pro' })).toMatchObject({ kind: 'unchanged' });
    const renewal = renewAtEnd(sub);
    expect((await h.deliver('invoice.paid', renewal.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe((15_000 + 60_000) * CREDIT);
    expect(liveSubs(customer)).toHaveLength(1);
  });

  it('a downgrade waiting, then an upgrade above the paid plan: the upgrade replaces it, charged in full now', async () => {
    const { creatorId, customer, sub } = await onPlan(PRO_PRICE, '2027-06-05');
    await changePlan(h.deps, { creatorId, planKey: 'basic' });
    h.stripe.nowSeconds = at('2027-06-15');
    const r = await changePlan(h.deps, { creatorId, planKey: 'max' });
    expect(r).toMatchObject({ kind: 'upgrade', from: 'pro', to: 'max', payment: 'paid' });
    const inv = h.stripe.invoices.get(h.stripe.subscriptions.get(sub.id)!.latest_invoice)!;
    expect(inv).toMatchObject({ billing_reason: 'subscription_update', amount_paid: 9900 });
    expect((await h.deliver('invoice.paid', inv.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe((60_000 + 150_000) * CREDIT);
    expect(liveSubs(customer)).toHaveLength(1);
    // A downgrade to basic again from max (the paid plan is now max).
    expect(await changePlan(h.deps, { creatorId, planKey: 'basic' })).toMatchObject({ kind: 'downgrade', from: 'max', to: 'basic' });
  });
});

describe('REQ-MON-16: refusals, and grants only from a paid invoice for a configured plan', () => {
  it('no plan: refused; an unknown plan: refused; an upgrade invoice not of a plan, not in full, or of two lines grants nothing', async () => {
    const lone = await h.creator();
    await expect(changePlan(h.deps, { creatorId: lone, planKey: 'pro' })).rejects.toMatchObject({ code: 'no_paid_plan' });
    const { creatorId, customer, sub } = await onPlan(PLAN_PRICE, '2027-07-05');
    await expect(changePlan(h.deps, { creatorId, planKey: 'gold' })).rejects.toMatchObject({ code: 'invalid' });
    const s = at('2027-07-10');
    const odd = h.stripe.addInvoice({ customer, subscription: sub.id, amountPaid: 3000, currency: 'usd', billingReason: 'subscription_update', lines: [{ price: ODD_PRICE, periodStart: s, periodEnd: s + 30 * 86400 }] });
    const part = h.stripe.addInvoice({ customer, subscription: sub.id, amountPaid: 3000, currency: 'usd', billingReason: 'subscription_update', lines: [{ price: PRO_PRICE, periodStart: s, periodEnd: s + 30 * 86400 }] });
    const two = h.stripe.addInvoice({ customer, subscription: sub.id, amountPaid: 4900, currency: 'usd', billingReason: 'subscription_update', lines: [
      { price: PRO_PRICE, periodStart: s, periodEnd: s + 30 * 86400 }, { price: PLAN_PRICE, periodStart: s, periodEnd: s + 30 * 86400 }] });
    expect((await h.deliver('invoice.paid', odd.id)).body.outcome).toBe('alerted');
    expect((await h.deliver('invoice.paid', part.id)).body.outcome).toBe('alerted');
    expect((await h.deliver('invoice.paid', two.id)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const raised = (await alertsOf(h)).filter((a) => [odd.id, part.id, two.id].includes(a.detail.invoice)).map((a) => a.kind).sort();
    expect(raised).toEqual(['payment_amount_mismatch', 'payment_unknown_price', 'payment_unknown_price']);
  });

  it('an upgrade\'s notice arriving after a later month already started is raised, not granted (out of order)', async () => {
    const { creatorId, sub } = await onPlan(PLAN_PRICE, '2027-08-05');
    h.stripe.nowSeconds = at('2027-08-20');
    await changePlan(h.deps, { creatorId, planKey: 'pro' });
    const up = h.stripe.invoices.get(h.stripe.subscriptions.get(sub.id)!.latest_invoice)!;
    const next = renewAtEnd(sub); // 2027-09-19: the pro month of September
    expect((await h.deliver('invoice.paid', next.id)).body.outcome).toBe('granted');
    const before = await balanceOf(h, creatorId);
    const d = await h.deliver('invoice.paid', up.id);
    expect(d.body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(before);
    expect((await alertsOf(h, 'payment_late_invoice')).some((a) => a.detail.invoice === up.id)).toBe(true);
  });
});
