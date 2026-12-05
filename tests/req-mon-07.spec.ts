// REQ-MON-07: the paid plan is a monthly subscription, one recurring Stripe price, held per creator account; one
// subscription covers all of that creator's channels.
// RTM: the Checkout session is created in subscription mode against one recurring $19/month USD Price; a paid
// subscription unlocks gated features on every channel of that creator.
//
// What this file proves (lib/payments against the Stripe stand-in and the local Postgres): the plan's hosted page is
// opened in subscription mode for the one configured price, quantity one, for the creator's own Stripe customer (made
// once, reused); the paid first invoice, delivered as a signed notice, makes the creator's plan active (the creator
// row, so every channel) and grants the month's credits through lib/credits' startBillingMonth; what the creator may
// read about the plan; the portal. The gating of features themselves is not built here (no such code exists yet).
// The price is a test value (PLAN_PRICE_CENTS 1900, usd): the setting has no product value in code.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { paymentsHarness, subscribe, balanceOf, activePlanFlag, PLAN_PRICE, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { makeCreator } from './helpers/ledger-db';
import { startPlanCheckout, startPortal, planFor, customerOf, PaymentsError, StripeClient, readPacks } from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('mon07')));
afterAll(async () => h?.close());

describe('REQ-MON-07 the plan: one recurring price, per creator', () => {
  it('opens Stripe\'s hosted page in subscription mode, for the one configured price, quantity one, for this creator', async () => {
    const creatorId = await h.creator();
    const page = await startPlanCheckout(h.deps, { creatorId });
    expect(page.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const req = h.stripe.requests.filter((r) => r.path === '/v1/checkout/sessions').at(-1)!;
    expect(req.form.get('mode')).toBe('subscription');
    expect(req.form.get('line_items[0][price]')).toBe(PLAN_PRICE);
    expect(req.form.get('line_items[0][quantity]')).toBe('1');
    expect(req.form.get('line_items[1][price]')).toBeNull();
    expect(req.form.get('client_reference_id')).toBe(creatorId);
    expect(req.form.get('success_url')).toBe(h.env.CHECKOUT_SUCCESS_URL);
    expect(req.form.get('cancel_url')).toBe(h.env.CHECKOUT_CANCEL_URL);
    expect(req.headers['stripe-version']).toBe('2026-11-18.endive');
    // The amount Stripe will charge is the price's: $19.00 in the stand-in, as configured.
    expect(h.stripe.sessions.get(page.sessionId)).toMatchObject({ amount_total: 1900, currency: 'usd' });
    // Recorded as ours, with the price and amount we expect.
    const { rows } = await h.t.pool.query(`select kind, price_id, amount_cents, currency from payments_checkouts where stripe_session_id = $1`, [page.sessionId]);
    expect(rows[0]).toMatchObject({ kind: 'plan', price_id: PLAN_PRICE, amount_cents: '1900', currency: 'usd' });
  });

  it('makes the creator\'s Stripe customer once and reuses it; no name or email of ours is sent', async () => {
    const creatorId = await h.creator();
    const before = h.stripe.requests.filter((r) => r.path === '/v1/customers').length;
    await Promise.all([startPlanCheckout(h.deps, { creatorId }), startPlanCheckout(h.deps, { creatorId }), startPlanCheckout(h.deps, { creatorId })]);
    const made = h.stripe.requests.filter((r) => r.path === '/v1/customers').slice(before);
    // Three at once may each ask, with the same idempotency key, so Stripe returns one customer to all.
    expect(new Set(made.map((r) => r.headers['idempotency-key']))).toEqual(new Set([`viralfarm-customer-${creatorId}`]));
    for (const r of made) {
      expect(r.form.get('email')).toBeNull();
      expect(r.form.get('name')).toBeNull();
    }
    const customer = await customerOf(h.t.pool, creatorId);
    expect(customer).toMatch(/^cus_/);
    // POSTs only: the plan page now also lists the customer's open pages (GET on the same path) to expire them.
    const sessions = h.stripe.requests.filter((r) => r.method === 'POST' && r.path === '/v1/checkout/sessions').slice(-3);
    expect(new Set(sessions.map((r) => r.form.get('customer')))).toEqual(new Set([customer]));
  });

  it('a paid first invoice makes the plan active for the creator (every channel) and grants the month\'s credits once', async () => {
    const { creatorId } = await makeCreator(h.t.pool, { channels: 3 });
    const s = await subscribe(h, creatorId, '2027-01');
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    const d = await h.deliver('invoice.paid', s.inv.id);
    expect(d, h.logs.join("\n")).toMatchObject({ status: 200, body: { outcome: "granted" } });
    // One flag on the creator: every channel of that creator is on the plan.
    expect(await activePlanFlag(h, creatorId)).toBe(true);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    const { rows } = await h.t.pool.query(`select kind, billing_month, micro_credits from credit_entries where creator_id = $1 order by id`, [creatorId]);
    expect(rows.map((r) => [r.kind, r.billing_month])).toEqual([['rollover_expiry', '2026-12'], ['plan_grant', '2027-01']]);
    const g = await h.t.pool.query(`select kind, source_id, billing_month from payments_grants where creator_id = $1`, [creatorId]);
    expect(g.rows).toEqual([{ kind: 'plan_month', source_id: s.inv.id, billing_month: '2027-01' }]);
  });

  it('a creator with an active plan is not sent to a second subscription; the portal is offered instead', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('customer.subscription.created', s.sub.id);
    await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'already_subscribed' });
    const portal = await startPortal(h.deps, { creatorId });
    expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    const req = h.stripe.requests.filter((r) => r.path === '/v1/billing_portal/sessions').at(-1)!;
    expect(req.form.get('customer')).toBe(s.customer);
    expect(req.form.get('return_url')).toBe(h.env.PORTAL_RETURN_URL);
  });

  it('the portal is refused to a creator who never paid (no customer to manage)', async () => {
    const creatorId = await h.creator();
    await expect(startPortal(h.deps, { creatorId })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('what a creator may read: status and renewal date, no Stripe id; through the view, only their own', async () => {
    const creatorId = await h.creator();
    expect(await planFor(h.t.pool, creatorId)).toEqual({ active: false, status: null, renewsAt: null, cancelAtPeriodEnd: false, planKey: null, paidPlanKey: null, changesAt: null }); // REQ-MON-16 added the last two
    const s = await subscribe(h, creatorId, '2027-02');
    await h.deliver('invoice.paid', s.inv.id);
    const p = await planFor(h.t.pool, creatorId, { env: h.env });
    // planKey (decision 103): our key for the plan; "plan" for the single-plan settings.
    expect(p).toMatchObject({ active: true, status: 'active', cancelAtPeriodEnd: false, planKey: 'plan' });
    expect(p.renewsAt?.getTime()).toBe(s.sub.items.data[0].current_period_end * 1000);
    expect(JSON.stringify(p)).not.toMatch(/sub_|cus_|price_/);

    // As the creator's own database session (Supabase's authenticated role): the view's row, and nobody else's.
    const other = await h.creator();
    const so = await subscribe(h, other, '2027-02');
    await h.deliver('invoice.paid', so.inv.id);
    const { rows: users } = await h.t.pool.query(`select user_id from creators where id = $1`, [creatorId]);
    const c = await h.t.connect();
    try {
      await c.query('begin');
      await c.query('set local role authenticated');
      await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [users[0].user_id]);
      const v = await c.query(`select * from creator_plans`);
      expect(v.rows).toHaveLength(1);
      expect(v.rows[0]).toMatchObject({ creator_id: creatorId, status: 'active', cancel_at_period_end: false });
      expect(Object.keys(v.rows[0]).sort()).toEqual(['cancel_at_period_end', 'creator_id', 'renews_at', 'status']);
      for (const table of ['payments_customers', 'payments_checkouts', 'payments_events', 'payments_grants']) {
        await c.query('savepoint s');
        await expect(c.query(`select * from ${table}`)).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback to savepoint s');
      }
      await c.query('savepoint s');
      await expect(c.query(`select stripe_subscription_id from payments_subscriptions`)).rejects.toMatchObject({ code: '42501' });
      await c.query('rollback to savepoint s');
      await c.query('rollback');
    } finally {
      await c.end();
    }
  });

  it('refuses to run with a key that is not a Stripe TEST secret key, and a live-mode answer from the API', async () => {
    for (const k of ['sk_live_abc', 'rk_live_abc', 'rk_test_abc', 'pk_test_abc', '', 'sk_test_']) {
      expect(() => new StripeClient({ secretKey: k })).toThrow(PaymentsError);
    }
    const creatorId = await h.creator();
    h.stripe.liveObjects = true;
    try {
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'not_test_mode' });
    } finally {
      h.stripe.liveObjects = false;
    }
  });

  it('every setting is named and has no product value: a missing one is refused before Stripe is asked', async () => {
    const creatorId = await h.creator();
    const n = h.stripe.requests.length;
    for (const name of ['STRIPE_PLAN_PRICE_ID', 'PLAN_PRICE_CENTS', 'PLAN_CURRENCY', 'CHECKOUT_SUCCESS_URL', 'CHECKOUT_CANCEL_URL', 'PORTAL_RETURN_URL']) {
      const env = { ...h.env, [name]: '' };
      await expect(startPlanCheckout({ ...h.deps, env }, { creatorId })).rejects.toMatchObject({ code: 'config', message: expect.stringContaining(name) });
    }
    expect(() => readPacks({ CREDIT_PACKS: '[{"key":"a","credits":1,"priceCents":1,"currency":"usd","priceId":"price_a"},{"key":"b","credits":1,"priceCents":1,"currency":"usd","priceId":"price_a"}]' })).toThrow(/twice/);
    expect(() => readPacks({ CREDIT_PACKS: '[{"key":"a","credits":0,"priceCents":1,"currency":"usd","priceId":"price_a"}]' })).toThrow(/credits/);
    expect(h.stripe.requests.length).toBe(n);
  });
});
