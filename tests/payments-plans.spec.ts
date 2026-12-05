// Decision 103 (DECISIONS-PENDING, 2026-12-05): more than one plan must be easy to add. The configuration is a LIST of
// plans (key, Stripe price id, price and currency, monthly credits, rollover cap); today's single plan is a list of one,
// and the old single-plan settings are still accepted (mapped to a list of one). The receiver maps a paid invoice to its
// plan by price id; the creator's plan read says which plan; startBillingMonth and the plan-end trim take that plan's
// amounts. Changing plans while one is active is NOT built: refused with a plain message.
//
// Against the Stripe stand-in and a throwaway Postgres. Every value is a test value.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PaymentsError, planFor, readPacks, readPlan, readPlans, startPlanCheckout } from '../lib/payments';
import { balanceParts } from '../lib/credits';
import { paymentsHarness, balanceOf, at, PACKS, PAYMENTS_ENV, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';

const PRO_PRICE = 'price_pro_test';
const PLANS = [
  { key: 'basic', priceId: PLAN_PRICE, priceCents: 1900, currency: 'usd', monthlyCredits: 20_000, rolloverCapCredits: 5_000, planEndKeepCredits: 0 },
  { key: 'pro', priceId: PRO_PRICE, priceCents: 4900, currency: 'usd', monthlyCredits: 60_000, rolloverCapCredits: 15_000, planEndKeepCredits: 7_000 },
];
/** The list replaces the single-plan settings; those are left empty (an empty setting counts as unset). */
const LIST_ENV = { PLANS: JSON.stringify(PLANS), STRIPE_PLAN_PRICE_ID: '', PLAN_PRICE_CENTS: '', PLAN_CURRENCY: '', PLAN_MONTHLY_CREDITS: '', ROLLOVER_CAP_CREDITS: '' };

let h: PaymentsHarness;
beforeAll(async () => {
  h = await paymentsHarness('plans', { env: LIST_ENV });
  h.stripe.addPrice({ id: PRO_PRICE, unit_amount: 4900, currency: 'usd', recurring: true });
});
afterAll(async () => h?.close());

/** The creator pays the plan page they opened: Stripe's subscription and its paid first invoice, for `price`. */
function pay(sessionId: string, price: string, cents: number, day: string) {
  const session = h.stripe.sessions.get(sessionId)!;
  const start = at(day);
  const sub = h.stripe.addSubscription({ customer: session.customer, priceId: price, periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = h.stripe.addInvoice({ customer: session.customer, subscription: sub.id, amountPaid: cents, currency: 'usd', billingReason: 'subscription_create', lines: [{ price, periodStart: start, periodEnd: start + 30 * 86400 }] });
  h.stripe.completeSession(sessionId, { paymentStatus: 'paid', subscription: sub.id });
  return { sub, inv, customer: session.customer as string };
}

describe('the plans setting', () => {
  it('the old single-plan settings still work: a list of one, key "plan", with PLAN_MONTHLY_CREDITS and ROLLOVER_CAP_CREDITS', () => {
    expect(readPlans(PAYMENTS_ENV)).toEqual([{ key: 'plan', priceId: PLAN_PRICE, amountCents: 1900, currency: 'usd', monthlyCredits: 20_000, rolloverCapCredits: 5_000, planEndKeepCredits: 0 }]);
    // Decision 112: PLAN_END_KEEP_CREDITS, 0 when unset (ElevenLabs' rule, decision 106).
    expect(readPlans({ ...PAYMENTS_ENV, PLAN_END_KEEP_CREDITS: '2500' })[0].planEndKeepCredits).toBe(2_500);
    expect(readPlan(PAYMENTS_ENV)).toMatchObject({ key: 'plan', priceId: PLAN_PRICE });
  });

  it('PLANS: a JSON list; the first is the default readPlan returns; keys and prices unique; not both forms at once', () => {
    const env = { ...PAYMENTS_ENV, ...LIST_ENV };
    const bad0 = () => () => readPlans({ ...env, PLANS: JSON.stringify([{ ...PLANS[0], planEndKeepCredits: undefined }]) });
    expect(readPlans(env).map((p) => [p.key, p.priceId, p.amountCents, p.monthlyCredits, p.rolloverCapCredits, p.planEndKeepCredits])).toEqual([
      ['basic', PLAN_PRICE, 1900, 20_000, 5_000, 0], ['pro', PRO_PRICE, 4900, 60_000, 15_000, 7_000],
    ]);
    expect(bad0()).toThrow(/planEndKeepCredits/);
    expect(readPlan(env).key).toBe('basic');
    const bad = (plans: unknown, over: Record<string, string> = {}) => () => readPlans({ ...env, PLANS: JSON.stringify(plans), ...over });
    expect(bad([PLANS[0], { ...PLANS[1], key: 'basic' }])).toThrow(/appears twice/);
    expect(bad([PLANS[0], { ...PLANS[1], priceId: PLAN_PRICE }])).toThrow(/used twice/);
    expect(bad([])).toThrow(/at least one/);
    expect(bad([{ ...PLANS[0], monthlyCredits: -1 }])).toThrow(/monthlyCredits/);
    expect(bad([{ ...PLANS[0], rolloverCapCredits: undefined }])).toThrow(/rolloverCapCredits/);
    expect(bad(PLANS, { STRIPE_PLAN_PRICE_ID: PLAN_PRICE })).toThrow(/not both/);
    expect(() => readPlans({ ...env, PLANS: 'not json' })).toThrow(PaymentsError);
    // A pack may not share any plan's price.
    expect(() => readPacks({ ...env, CREDIT_PACKS: JSON.stringify([{ ...PACKS[0], priceId: PRO_PRICE }]) }, readPlans(env))).toThrow(/used twice/);
  });
});

describe('two plans on sale', () => {
  it('the plan page opens for the plan asked for; with two plans the plan must be named', async () => {
    const creatorId = await h.creator();
    await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/basic, pro/) });
    await expect(startPlanCheckout(h.deps, { creatorId, planKey: 'gold' })).rejects.toMatchObject({ code: 'invalid' });
    const page = await startPlanCheckout(h.deps, { creatorId, planKey: 'pro' });
    const session = h.stripe.sessions.get(page.sessionId)!;
    expect(session.line_items.data.map((l: any) => l.price.id ?? l.price)).toEqual([PRO_PRICE]);
    const rec = await h.t.pool.query(`select price_id, amount_cents::int as amount_cents from payments_checkouts where stripe_session_id = $1`, [page.sessionId]);
    expect(rec.rows[0]).toMatchObject({ price_id: PRO_PRICE, amount_cents: 4900 });
  });

  it('a paid invoice grants ITS plan\'s monthly credits; the creator\'s plan read names the plan', async () => {
    const basic = await h.creator();
    const pro = await h.creator();
    const b = pay((await startPlanCheckout(h.deps, { creatorId: basic, planKey: 'basic' })).sessionId, PLAN_PRICE, 1900, '2027-01-05');
    const p = pay((await startPlanCheckout(h.deps, { creatorId: pro, planKey: 'pro' })).sessionId, PRO_PRICE, 4900, '2027-01-05');
    expect((await h.deliver('invoice.paid', b.inv.id)).body.outcome).toBe('granted');
    expect((await h.deliver('invoice.paid', p.inv.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, basic)).toBe(20_000 * CREDIT);
    expect(await balanceOf(h, pro)).toBe(60_000 * CREDIT);
    expect(await planFor(h.t.pool, pro, { env: h.env })).toMatchObject({ active: true, planKey: 'pro' });
    expect(await planFor(h.t.pool, basic, { env: h.env })).toMatchObject({ active: true, planKey: 'basic' });
    // The amount must match the plan of that price: a pro price paid at basic's amount grants nothing.
    const odd = await h.creator();
    const o = pay((await startPlanCheckout(h.deps, { creatorId: odd, planKey: 'pro' })).sessionId, PRO_PRICE, 1900, '2027-01-05');
    expect((await h.deliver('invoice.paid', o.inv.id)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, odd)).toBe(0);
  });

  it('the month\'s turn takes the plan\'s own cap; the plan\'s end keeps the plan\'s own planEndKeepCredits', async () => {
    const creatorId = await h.creator();
    const p = pay((await startPlanCheckout(h.deps, { creatorId, planKey: 'pro' })).sessionId, PRO_PRICE, 4900, '2027-01-05');
    await h.deliver('invoice.paid', p.inv.id);
    // Renewal for February: January's 60,000 trimmed to pro's cap of 15,000, then 60,000 added.
    const s = h.stripe.subscriptions.get(p.sub.id)!;
    const start = at('2027-02-05');
    s.items.data[0].current_period_start = start;
    s.items.data[0].current_period_end = start + 30 * 86400;
    const feb = h.stripe.addInvoice({ customer: p.customer, subscription: p.sub.id, amountPaid: 4900, currency: 'usd', billingReason: 'subscription_cycle', lines: [{ price: PRO_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }] });
    await h.deliver('invoice.paid', feb.id);
    expect(await balanceOf(h, creatorId)).toBe(75_000 * CREDIT);
    s.status = 'canceled';
    await h.deliver('customer.subscription.deleted', p.sub.id);
    expect((await balanceParts(h.t.pool, creatorId, { env: h.env })).planMicroCredits).toBe(7_000 * CREDIT);
  });

  it('changing plans is not built: a creator with an active plan asking for another (or the same) is refused in plain words, nothing opened', async () => {
    const creatorId = await h.creator();
    const b = pay((await startPlanCheckout(h.deps, { creatorId, planKey: 'basic' })).sessionId, PLAN_PRICE, 1900, '2027-01-05');
    await h.deliver('invoice.paid', b.inv.id);
    const before = h.stripe.sessions.size;
    await expect(startPlanCheckout(h.deps, { creatorId, planKey: 'pro' })).rejects.toMatchObject({
      code: 'already_subscribed', message: expect.stringMatching(/already have the basic plan.*Change plan/) /* REQ-MON-16: the change is changePlan's */,
    });
    await expect(startPlanCheckout(h.deps, { creatorId, planKey: 'basic' })).rejects.toMatchObject({ code: 'already_subscribed', message: expect.stringMatching(/already have the basic plan/) });
    expect(h.stripe.sessions.size).toBe(before);
  });
});
