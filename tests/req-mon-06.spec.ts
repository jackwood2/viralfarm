// REQ-MON-06: if payment fails (e.g. card declined) mid-checkout, the creator sees a clear error, remains on the free
// tier, and no feature partially unlocks.
// RTM: a simulated declined card shows a clear error, the account stays on the free tier, and no gated feature unlocks.
//
// What this file proves (lib/payments against the Stripe stand-in): the error the creator sees on a declined card is
// Stripe's hosted page's own (DECISIONS-PENDING 92: no card form of ours), so it is not tested here; what is proved is
// the back end's side: a declined first payment (an incomplete subscription, a failed first invoice) leaves the plan
// inactive and grants nothing, and is raised; a failed renewal is raised and takes back nothing already granted; a
// delayed pack payment that fails grants nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { paymentsHarness, subscribe, renew, buyPack, balanceOf, activePlanFlag, alertsOf, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { planFor, startPackCheckout } from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('mon06')));
afterAll(async () => h?.close());

describe('REQ-MON-06 a failed payment unlocks nothing', () => {
  it('a declined first payment: the subscription incomplete, the invoice open; the plan stays inactive, nothing granted, raised', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01', { status: 'incomplete', invoiceStatus: 'open' });
    for (const [type, id] of [
      ['customer.subscription.created', s.sub.id],
      ['invoice.payment_failed', s.inv.id],
      ['checkout.session.completed', s.page.sessionId],
    ] as const) {
      expect((await h.deliver(type, id)).status).toBe(200);
    }
    // A notice that the invoice was paid, when Stripe says it is not, grants nothing either.
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('alerted');
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    expect(await planFor(h.t.pool, creatorId)).toMatchObject({ active: false, status: 'incomplete' });
    expect(await balanceOf(h, creatorId)).toBe(0);
    // No feature that needs a plan opens: a pack's page is refused.
    await expect(startPackCheckout(h.deps, { creatorId, packKey: 'small' })).rejects.toMatchObject({ code: 'no_paid_plan' });
    expect((await alertsOf(h, 'payment_first_payment_failed')).some((a) => a.detail.creator === creatorId)).toBe(true);
    // Stripe gives up after 23 hours: incomplete_expired. Still nothing.
    h.stripe.subscriptions.get(s.sub.id)!.status = 'incomplete_expired';
    await h.deliver('customer.subscription.updated', s.sub.id);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
  });

  it('the creator retries with a card that works: the same subscription becomes active and the month is granted once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01', { status: 'incomplete', invoiceStatus: 'open' });
    await h.deliver('invoice.payment_failed', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.status = 'active';
    h.stripe.invoices.get(s.inv.id)!.status = 'paid';
    await h.deliver('invoice.paid', s.inv.id);
    expect(await activePlanFlag(h, creatorId)).toBe(true);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('a failed renewal is raised; the plan is no longer active (past_due); credits already granted are not taken back', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const inv2 = renew(h, s.sub, '2027-02', { status: 'open' });
    h.stripe.subscriptions.get(s.sub.id)!.status = 'past_due';
    const d = await h.deliver('invoice.payment_failed', inv2.id);
    expect(d.body.outcome).toBe('alerted');
    expect((await alertsOf(h, 'payment_renewal_failed')).some((a) => a.detail.creator === creatorId && a.detail.status === 'past_due')).toBe(true);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    // Stripe's retry succeeds: active again, February granted (January's plan credits trimmed to the cap first).
    h.stripe.subscriptions.get(s.sub.id)!.status = 'active';
    h.stripe.invoices.get(inv2.id)!.status = 'paid';
    expect((await h.deliver('invoice.paid', inv2.id)).body.outcome).toBe('granted');
    expect(await activePlanFlag(h, creatorId)).toBe(true);
    expect(await balanceOf(h, creatorId)).toBe((5_000 + 20_000) * CREDIT);
  });

  it('a delayed pack payment that fails grants nothing and is raised', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    const p = await buyPack(h, creatorId, 'small', 'unpaid');
    expect((await h.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('awaiting_payment');
    expect((await h.deliver('checkout.session.async_payment_failed', p.page.sessionId)).body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    expect((await alertsOf(h, 'payment_async_failed')).some((a) => a.detail.session === p.page.sessionId)).toBe(true);
  });
});
