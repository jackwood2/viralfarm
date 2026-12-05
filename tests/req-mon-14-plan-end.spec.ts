// REQ-MON-14, decisions 102 and 112 (DECISIONS-PENDING, 2026-12-05): when a plan ends (cancelled and its paid period
// over, or lapsed unpaid after Stripe's retries), the plan credits are trimmed ONCE to what the plan keeps after it ends
// (PLAN_END_KEEP_CREDITS, per plan: 0 or a number; NOT the rollover cap) and nothing is granted;
// what remains stays with no time limit; bought credits are untouched. Built as lib/credits' own idempotent function
// `endPlan` (startBillingMonth is not bent to do it), called from lib/payments' handling of the ending event, safe
// against the event arriving twice, late, or before the plan's last invoice.
//
// Credits are checked against the real lib/credits on Postgres; payments against the Stripe stand-in
// (tests/helpers/stripe-standin.ts). Settings are test values: PLAN_MONTHLY_CREDITS 20,000, ROLLOVER_CAP_CREDITS 5,000,
// PLAN_END_KEEP_CREDITS 3,000 (different from the cap, so the test tells them apart).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { balance, balanceParts, charge, endPlan, purchaseCredits, refund, startBillingMonth } from '../lib/credits';
import { startPlanCheckout } from '../lib/payments';
import { createLedgerTestDb, newCreator, env, key, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { paymentsHarness, subscribe, renew, buyPack, balanceOf, alertsOf, at, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';

let t: LedgerTestDb;
let h: PaymentsHarness;
beforeAll(async () => {
  t = await createLedgerTestDb('planend');
  h = await paymentsHarness('planendpay', { env: { PLAN_END_KEEP_CREDITS: '3000' } });
});
afterAll(async () => { await t?.drop(); await h?.close(); });

const planCredits = async (db: LedgerTestDb['pool'], creatorId: string) => (await balanceParts(db, creatorId, { env: env() })).planMicroCredits;

describe('lib/credits endPlan: the plan credits trimmed once to what the plan keeps, nothing granted', () => {
  it('trims plan credits above keepCredits, grants nothing, leaves bought credits whole', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    await purchaseCredits(t.pool, { creatorId, microCredits: 3_000 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env() });
    await charge(t.pool, { creatorId, projectId: randomUUID(), kind: 'model', providerCostUsdMicros: 500_000, idempotencyKey: key() }, { env: env() }); // 1,000 credits, plan first
    const r = await endPlan(t.pool, { creatorId, keepCredits: 5_000 }, { env: env() });
    expect(r).toMatchObject({ month: '2027-01', duplicate: false });
    expect(r.turn?.expiredMicroCredits).toBe((19_000 - 5_000) * CREDIT);
    expect(await planCredits(t.pool, creatorId)).toBe(5_000 * CREDIT);
    expect((await balanceParts(t.pool, creatorId, { env: env() })).boughtMicroCredits).toBe(3_000 * CREDIT);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(8_000 * CREDIT);
    const grants = await t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'plan_grant'`, [creatorId]);
    expect(grants.rows[0].n).toBe(1);
  });

  it('is idempotent: called again (at once, or after more plan credits arrive) it trims nothing more; what remains has no time limit', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    const [a, b] = await Promise.all([endPlan(t.pool, { creatorId, keepCredits: 5_000 }, { env: env() }), endPlan(t.pool, { creatorId, keepCredits: 5_000 }, { env: env() })]);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    await refund(t.pool, { creatorId, microCredits: 2_000 * CREDIT, givenBy: 'team', reason: 'test', idempotencyKey: key() });
    const again = await endPlan(t.pool, { creatorId, keepCredits: 5_000 }, { env: env() });
    expect(again.duplicate).toBe(true);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(7_000 * CREDIT);
    const turns = await t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'rollover_expiry' and billing_month = '2027-01'`, [creatorId]);
    expect(turns.rows[0].n).toBe(1);
  });

  it('keeps exactly keepCredits (12,000 here; 0 keeps none); a creator under it keeps everything; a creator never granted is left alone', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect((await endPlan(t.pool, { creatorId, keepCredits: 12_000 }, { env: env() })).turn?.expiredMicroCredits).toBe(8_000 * CREDIT);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(12_000 * CREDIT);

    const zero = (await newCreator(t.pool)).creatorId;
    await startBillingMonth(t.pool, { creatorId: zero, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    await purchaseCredits(t.pool, { creatorId: zero, microCredits: 1_000 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env() });
    await endPlan(t.pool, { creatorId: zero, keepCredits: 0 }, { env: env() });
    expect(await balance(t.pool, zero, { env: env() })).toBe(1_000 * CREDIT); // the purchase only
    await expect(endPlan(t.pool, { creatorId: zero, keepCredits: -1 }, { env: env() })).rejects.toMatchObject({ code: 'invalid' });

    const low = (await newCreator(t.pool)).creatorId;
    await startBillingMonth(t.pool, { creatorId: low, billingMonth: '2027-01', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: '1000' }) });
    expect((await endPlan(t.pool, { creatorId: low, keepCredits: 5_000 }, { env: env() })).turn?.expiredMicroCredits).toBe(0);
    expect(await balance(t.pool, low, { env: env() })).toBe(1_000 * CREDIT);

    const none = (await newCreator(t.pool)).creatorId;
    expect(await endPlan(t.pool, { creatorId: none, keepCredits: 5_000 }, { env: env() })).toEqual({ month: null, turn: null, duplicate: false });
  });

  it('a creator who subscribes again later: the next month starts as usual and the ended month is not turned twice', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    await endPlan(t.pool, { creatorId, keepCredits: 5_000 }, { env: env() });
    const r = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
    expect(r.turn).toBeNull();
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(25_000 * CREDIT);
  });
});

describe('lib/payments: the plan ends, in each order the notices can arrive', () => {
  it('cancelled in the portal, ended at the period\'s end (customer.subscription.deleted): plan credits trimmed to PLAN_END_KEEP_CREDITS, the pack kept', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const pack = await buyPack(h, creatorId, 'small');
    expect((await h.deliver('checkout.session.completed', pack.page.sessionId)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT);
    const sub = h.stripe.subscriptions.get(s.sub.id)!;
    sub.status = 'canceled';
    sub.canceled_at = at('2027-02-05');
    const d = await h.deliver('customer.subscription.deleted', s.sub.id);
    expect(d.status).toBe(200);
    expect(await balanceOf(h, creatorId)).toBe((3_000 + 5_000) * CREDIT);
    expect(await planCredits(h.t.pool, creatorId)).toBe(3_000 * CREDIT);
    const a = (await alertsOf(h, 'payment_subscription_cancelled')).find((x) => x.detail.creator === creatorId);
    expect(a.detail.planEnd).toMatchObject({ month: '2027-01', expiredMicroCredits: 17_000 * CREDIT, keepCredits: 3_000 });

    // The same end told again (another event id: .updated with status canceled, then .deleted resent): nothing more.
    expect((await h.deliver('customer.subscription.updated', s.sub.id)).status).toBe(200);
    expect((await h.deliver('customer.subscription.deleted', s.sub.id)).status).toBe(200);
    expect(await balanceOf(h, creatorId)).toBe(8_000 * CREDIT);
  });

  it('lapsed unpaid after Stripe\'s retries (status unpaid): trimmed the same way; paid later, the next month is granted', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const feb = renew(h, s.sub, '2027-02', { status: 'open' });
    await h.deliver('invoice.payment_failed', feb.id);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'past_due';
    await h.deliver('customer.subscription.updated', s.sub.id);
    expect(await balanceOf(h, creatorId), 'past_due is still retrying: the plan has not ended').toBe(20_000 * CREDIT);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'unpaid';
    await h.deliver('customer.subscription.updated', s.sub.id);
    expect(await balanceOf(h, creatorId)).toBe(3_000 * CREDIT);
    // The creator pays the open invoice in the portal: the subscription is active again and February is granted.
    h.stripe.invoices.get(feb.id)!.status = 'paid';
    h.stripe.subscriptions.get(s.sub.id)!.status = 'active';
    expect((await h.deliver('invoice.paid', feb.id)).body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe(23_000 * CREDIT);
  });

  it('the end arrives BEFORE the last invoice\'s notice: the late grant is trimmed too, so the result is the same as in order', async () => {
    const inOrder = await h.creator();
    const early = await h.creator();
    for (const [creatorId, endFirst] of [[inOrder, false], [early, true]] as const) {
      const s = await subscribe(h, creatorId, '2027-01');
      await h.deliver('invoice.paid', s.inv.id);
      const feb = renew(h, s.sub, '2027-02');
      const sub = h.stripe.subscriptions.get(s.sub.id)!;
      sub.status = 'canceled'; // cancelled at once just after the renewal was paid
      if (endFirst) {
        await h.deliver('customer.subscription.deleted', s.sub.id);
        expect((await h.deliver('invoice.paid', feb.id)).body.outcome).toBe('granted');
      } else {
        sub.status = 'active';
        expect((await h.deliver('invoice.paid', feb.id)).body.outcome).toBe('granted');
        sub.status = 'canceled';
        await h.deliver('customer.subscription.deleted', s.sub.id);
      }
    }
    expect(await balanceOf(h, inOrder)).toBe(3_000 * CREDIT);
    expect(await balanceOf(h, early)).toBe(3_000 * CREDIT);
  });

  it('the end arrives LATE, after the creator subscribed again: the new plan is not trimmed', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    // A new plan, paid in March, before the old one's end was handled.
    const page = await startPlanCheckout(h.deps, { creatorId });
    const session = h.stripe.sessions.get(page.sessionId)!;
    const start = at('2027-03-05');
    const sub2 = h.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    const inv2 = h.stripe.addInvoice({ customer: session.customer, subscription: sub2.id, amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create', lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }] });
    h.stripe.completeSession(page.sessionId, { paymentStatus: 'paid', subscription: sub2.id });
    await h.deliver('invoice.paid', inv2.id);
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT); // January's 20,000 trimmed to 5,000 at March's start, plus March
    await h.deliver('customer.subscription.deleted', s.sub.id);
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT);
  });

  it('a second subscription we cancelled as a duplicate ends without trimming the plan that continues', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const dup = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: at('2027-01-10'), periodEnd: at('2027-02-10') });
    await h.deliver('customer.subscription.created', dup.id); // cancelled at Stripe now, as a duplicate
    expect(h.stripe.subscriptions.get(dup.id)!.status).toBe('canceled');
    await h.deliver('customer.subscription.deleted', dup.id);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});
