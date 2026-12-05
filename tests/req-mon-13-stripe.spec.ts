// REQ-MON-13: a creator on a paid plan can buy extra credits at any time, at a price per credit that is a setting;
// bought credits are added to the same balance. tests/req-mon-13.spec.ts (lib/credits) proves the balance's side; this
// file proves the payment's side, through Stripe (lib/payments against the Stripe stand-in):
//   - the packs on sale and their prices are a setting (CREDIT_PACKS: credits and price), so the price per credit is;
//   - a pack's hosted page is refused without an active plan;
//   - the credits granted are the ones WE recorded for the page we opened, from our settings by price id, granted once
//     per payment (purchaseCredits, keyed by the payment's id), only once Stripe says the session is paid;
//   - a delayed payment is granted when it succeeds, once, whichever notice arrives first;
//   - a session we did not open, another price, another amount or currency is raised, not granted;
//   - a refund and a dispute are raised and take nothing back (the owner decides).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { paymentsHarness, subscribe, buyPack, balanceOf, alertsOf, PACKS, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { allAtOnce } from './helpers/ledger-db';
import { startPackCheckout, readPacks } from '../lib/payments';
import { balanceParts } from '../lib/credits';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('mon13s')));
afterAll(async () => h?.close());

async function planCreator(month = '2027-01'): Promise<string> {
  const creatorId = await h.creator();
  const s = await subscribe(h, creatorId, month);
  await h.deliver('invoice.paid', s.inv.id);
  return creatorId;
}

describe('REQ-MON-13 buying extra credits through Stripe', () => {
  it('the packs and their prices are a setting: credits and price each, so the price per credit is too', () => {
    expect(readPacks(h.env).map((p) => [p.key, p.credits, p.amountCents, p.currency])).toEqual(PACKS.map((p) => [p.key, p.credits, p.priceCents, p.currency]));
  });

  it('without an active plan the pack\'s page is refused and Stripe is not asked', async () => {
    const creatorId = await h.creator();
    const n = h.stripe.requests.length;
    await expect(startPackCheckout(h.deps, { creatorId, packKey: 'small' })).rejects.toMatchObject({ code: 'no_paid_plan' });
    expect(h.stripe.requests.length).toBe(n);
    await expect(startPackCheckout(h.deps, { creatorId, packKey: 'nope' })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('a paid pack adds its credits, from our settings, as bought credits, once', async () => {
    const creatorId = await planCreator();
    const p = await buyPack(h, creatorId, 'large');
    const req = h.stripe.requests.filter((r) => r.path === '/v1/checkout/sessions').at(-1)!;
    expect(req.form.get('mode')).toBe('payment');
    expect(req.form.get('line_items[0][price]')).toBe('price_pack_large_test');
    expect(req.form.get('line_items[0][quantity]')).toBe('1');
    expect(req.form.get('line_items[0][adjustable_quantity][enabled]')).toBeNull();
    const d = await h.deliver('checkout.session.completed', p.page.sessionId);
    expect(d.body.outcome).toBe('granted');
    await h.deliver('checkout.session.completed', p.page.sessionId); // another event for the same payment
    const parts = await balanceParts(h.t.pool, creatorId, { env: h.env });
    expect(parts).toMatchObject({ planMicroCredits: 20_000 * CREDIT, boughtMicroCredits: 25_000 * CREDIT });
    const { rows } = await h.t.pool.query(`select idempotency_key from credit_entries where creator_id = $1 and kind = 'purchase'`, [creatorId]);
    expect(rows).toEqual([{ idempotency_key: `stripe_payment:${p.paymentIntent}` }]);
  });

  it('a delayed payment: nothing while unpaid, granted once when it succeeds, whichever notice comes first, even all at once', async () => {
    const creatorId = await planCreator();
    const p = await buyPack(h, creatorId, 'small', 'unpaid');
    expect((await h.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('awaiting_payment');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    h.stripe.completeSession(p.page.sessionId, { paymentStatus: 'paid' });
    const rs = await allAtOnce(6, async (i, ready) => {
      await ready;
      return h.deliver(i % 2 ? 'checkout.session.async_payment_succeeded' : 'checkout.session.completed', p.page.sessionId);
    });
    expect(rs.filter((r) => r.body.outcome === 'granted')).toHaveLength(1);
    expect(await balanceOf(h, creatorId)).toBe(25_000 * CREDIT);
  });

  it('a session we did not open, another price, another amount or currency, or no payment is raised and grants nothing', async () => {
    const creatorId = await planCreator();
    const start = await balanceOf(h, creatorId);
    // Another amount.
    const a = await buyPack(h, creatorId, 'small');
    h.stripe.completeSession(a.page.sessionId, { paymentStatus: 'paid', amountTotal: 1 });
    expect((await h.deliver('checkout.session.completed', a.page.sessionId)).body.outcome).toBe('alerted');
    // Another currency.
    const c = await buyPack(h, creatorId, 'small');
    h.stripe.completeSession(c.page.sessionId, { paymentStatus: 'paid', currency: 'eur' });
    expect((await h.deliver('checkout.session.completed', c.page.sessionId)).body.outcome).toBe('alerted');
    // Another price on the session than the one we opened it with.
    const b = await buyPack(h, creatorId, 'small');
    h.stripe.sessions.get(b.page.sessionId)!.line_items.data[0].price.id = 'price_pack_large_test';
    expect((await h.deliver('checkout.session.completed', b.page.sessionId)).body.outcome).toBe('alerted');
    // A quantity of two.
    const q = await buyPack(h, creatorId, 'small');
    h.stripe.sessions.get(q.page.sessionId)!.line_items.data[0].quantity = 2;
    expect((await h.deliver('checkout.session.completed', q.page.sessionId)).body.outcome).toBe('alerted');
    // A session that is not ours (made on Stripe's side, e.g. a payment link), for our customer.
    const foreign = { ...h.stripe.sessions.get(a.page.sessionId)!, id: 'cs_test_notOurs', payment_intent: 'pi_notOurs' };
    h.stripe.sessions.set(foreign.id, foreign);
    expect((await h.deliver('checkout.session.completed', foreign.id)).body.outcome).toBe('alerted');
    // No payment required.
    const z = await buyPack(h, creatorId, 'small');
    h.stripe.completeSession(z.page.sessionId, { paymentStatus: 'no_payment_required' });
    expect((await h.deliver('checkout.session.completed', z.page.sessionId)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(start);
    const kinds = (await alertsOf(h)).filter((x) => x.detail.creator === creatorId).map((x) => x.kind);
    expect(kinds).toEqual(expect.arrayContaining(['payment_amount_mismatch', 'payment_unknown_price', 'payment_unknown_checkout']));
  });

  it('a creator whose plan lapsed after opening the page still gets what they paid for (the plan was checked at the page)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const p = await buyPack(h, creatorId, 'small');
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    await h.deliver('customer.subscription.deleted', s.sub.id);
    expect((await h.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('granted');
    // The pack's 5,000 in full; the plan's 20,000 trimmed to PLAN_END_KEEP_CREDITS (unset here: 0) when the plan
    // ended (decisions 102, 112).
    expect(await balanceOf(h, creatorId)).toBe(5_000 * CREDIT);
  });

  it('a refund and a dispute are raised with what was granted; nothing is taken back', async () => {
    const creatorId = await planCreator();
    const p = await buyPack(h, creatorId, 'small');
    await h.deliver('checkout.session.completed', p.page.sessionId);
    const before = await balanceOf(h, creatorId);
    const ch = h.stripe.addCharge({ customer: p.customer, paymentIntent: p.paymentIntent, amountRefunded: 500 });
    expect((await h.deliver('charge.refunded', ch.id)).body.outcome).toBe('alerted');
    const dp = h.stripe.addDispute({ charge: ch.id, paymentIntent: p.paymentIntent, amount: 500 });
    expect((await h.deliver('charge.dispute.created', dp.id)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(before);
    const refund = (await alertsOf(h, 'payment_refunded')).find((x) => x.detail.charge === ch.id);
    expect(refund.detail).toMatchObject({ creator: creatorId, payment: p.paymentIntent, amountRefunded: 500 });
    expect(refund.detail.grantedPack).not.toBeNull();
    const dispute = (await alertsOf(h, 'payment_disputed')).find((x) => x.detail.dispute === dp.id);
    expect(dispute.detail).toMatchObject({ creator: creatorId, payment: p.paymentIntent });
  });
});
