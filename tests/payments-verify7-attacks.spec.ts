// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B1): attacks on the payments part
// of e07c0b8 (the plan-page guard, the automatic cancel of a second subscription, every statement after the role
// switch). "FAULT (severity) ..." tests fail now and pass once the fault is fixed; "RISK ..." tests pass and pin down a
// behaviour the owner should know about; plain titles hold. Stripe is the stand-in (tests/helpers/stripe-standin.ts),
// played slow or failing by wrapping its request handler; the database is a throwaway local one.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { paymentsHarness, subscribe, renew, alertsOf, activePlanFlag, PLAN_PRICE, at, type PaymentsHarness } from './helpers/payments';
import { startPlanCheckout, PaymentsError, type PaymentsDeps } from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('pv7b1')));
afterAll(async () => h?.close());

type Handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>;
/** Wraps the stand-in's request handler (the server calls `this.handle` at each request). Returns a function that restores it. */
function wrapStripe(hh: PaymentsHarness, wrap: (orig: Handler) => Handler): () => void {
  const s = hh.stripe as unknown as { handle: Handler };
  const orig = s.handle.bind(hh.stripe);
  s.handle = wrap(orig);
  return () => { s.handle = orig; };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const grantsOf = async (creatorId: string) =>
  (await h.t.pool.query(`select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month`, [creatorId])).rows.map((r) => r.billing_month);

describe('payments, verify 7: one creator and the database pool', () => {
  it('FAULT (medium): one creator asking for the plan page many times at once holds every database connection while Stripe answers; another creator\'s query waits', async () => {
    // The web server has ONE pool (lib/db servicePool, WEB_DB_POOL_MAX, default 8) for every route of every creator.
    // startPlanCheckout keeps a transaction open, holding the creator's advisory lock, through four or more calls to
    // Stripe (list subscriptions, list open pages, retrieve each page recorded in the last day, expire, create); the
    // other requests of the same creator each hold a connection while they wait for that lock. No connection timeout.
    const pool = new pg.Pool({ connectionString: h.t.url, max: 4 });
    pool.on('error', () => {});
    const deps: PaymentsDeps = { ...h.deps, db: pool };
    const restore = wrapStripe(h, (orig) => async (req, res) => { await sleep(250); return orig(req, res); });
    try {
      const attacker = await h.creator();
      await startPlanCheckout(deps, { creatorId: attacker }); // its customer exists: the clicks below go straight to the lock
      const clicks = Array.from({ length: 8 }, () => startPlanCheckout(deps, { creatorId: attacker }).catch((e) => e));
      await sleep(400);
      const t0 = Date.now();
      await pool.query('select 1'); // any other creator's request on the same pool
      const waited = Date.now() - t0;
      await Promise.all(clicks);
      expect(waited, `another creator's statement waited ${waited} ms behind one creator's plan-page clicks`).toBeLessThan(1000);
    } finally {
      restore();
      await pool.end();
    }
  });
});

describe('payments, verify 7: Stripe failing mid-way', () => {
  it('Stripe failing to list the subscriptions: no page is opened and nothing is expired (fails closed)', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    const restore = wrapStripe(h, (orig) => async (req, res) => {
      if (req.method === 'GET' && (req.url ?? '').startsWith('/v1/subscriptions?')) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"type":"api_error","message":"down"}}'); return; }
      return orig(req, res);
    });
    try {
      const before = h.stripe.sessions.size;
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toBeTruthy();
      expect(h.stripe.sessions.size).toBe(before);
      expect(h.stripe.sessions.get(p1.sessionId)!.status).toBe('open');
    } finally {
      restore();
    }
  });

  it('Stripe refusing to expire an open page (and it is still open): no second page is opened (fails closed)', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    const restore = wrapStripe(h, (orig) => async (req, res) => {
      if (req.method === 'POST' && (req.url ?? '').endsWith('/expire')) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"type":"api_error","message":"down"}}'); return; }
      return orig(req, res);
    });
    try {
      const before = h.stripe.sessions.size;
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toBeTruthy();
      expect(h.stripe.sessions.size).toBe(before);
      expect(h.stripe.sessions.get(p1.sessionId)!.status).toBe('open');
    } finally {
      restore();
    }
  });

  it('Stripe failing to make the new page after the old one was expired: the creator has no open page, and the next try opens one', async () => {
    const creatorId = await h.creator();
    const p1 = await startPlanCheckout(h.deps, { creatorId });
    let fail = true;
    const restore = wrapStripe(h, (orig) => async (req, res) => {
      if (fail && req.method === 'POST' && req.url === '/v1/checkout/sessions') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"type":"api_error","message":"down"}}'); return; }
      return orig(req, res);
    });
    try {
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toBeTruthy();
      expect(h.stripe.sessions.get(p1.sessionId)!.status).toBe('expired');
      fail = false;
      const p3 = await startPlanCheckout(h.deps, { creatorId });
      expect(h.stripe.sessions.get(p3.sessionId)!.status).toBe('open');
    } finally {
      restore();
    }
  });

  it('RISK: a second subscription Stripe will not cancel blocks every later notice of that creator (each answered 500, retried by Stripe): the kept plan\'s paid month is not granted meanwhile, and no alert row says so', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-06');
    const start = at('2027-06-07');
    const dup = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    const restore = wrapStripe(h, (orig) => async (req, res) => {
      if (req.method === 'DELETE') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"type":"api_error","message":"down"}}'); return; }
      return orig(req, res);
    });
    try {
      const d = await h.deliver('invoice.paid', s.inv.id);
      expect(d.status).toBe(500);
      expect(await grantsOf(creatorId)).toEqual([]);
      expect(h.stripe.subscriptions.get(dup.id)!.status).toBe('active');
      expect((await alertsOf(h)).filter((a) => a.detail.creator === creatorId)).toEqual([]);
    } finally {
      restore();
    }
    // Once Stripe cancels again, Stripe's retry of the same notice grants the month and cancels the duplicate.
    const again = await h.deliver('invoice.paid', s.inv.id);
    expect(again.body.outcome).toBe('granted');
    expect(h.stripe.subscriptions.get(dup.id)!.status).toBe('canceled');
  });
});

describe('payments, verify 7: which subscription is kept', () => {
  it('RISK: the oldest subscription in good standing is kept even when it is set to end (cancel at period end); the newer one the creator just paid is cancelled, and the creator is left with a plan that ends (refund by hand)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-07');
    await h.deliver('invoice.paid', s.inv.id);
    h.stripe.subscriptions.get(s.sub.id)!.cancel_at_period_end = true;
    await h.deliver('customer.subscription.updated', s.sub.id);
    // A newer subscription paid on Stripe's side (the dashboard, a race): the creator meant it to replace the ending one.
    const start = at('2027-07-20');
    const dup = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    expect((await h.deliver('customer.subscription.created', dup.id)).body.outcome).toBe('alerted');
    expect(h.stripe.subscriptions.get(dup.id)!.status).toBe('canceled');
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('active');
    expect(h.stripe.subscriptions.get(s.sub.id)!.cancel_at_period_end).toBe(true);
  });

  it('two subscriptions with the same `created` second: every notice keeps the same one, whichever arrives first', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-08');
    const created = h.stripe.subscriptions.get(s.sub.id)!.created as number;
    const start = at('2027-08-05');
    const twin = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400, created });
    await Promise.all([h.deliver('customer.subscription.created', twin.id), h.deliver('customer.subscription.created', s.sub.id)]);
    const live = [s.sub.id, twin.id].filter((id) => h.stripe.subscriptions.get(id)!.status === 'active');
    expect(live).toHaveLength(1);
    expect(live[0]).toBe([s.sub.id, twin.id].sort()[0]);
  });

  it('an older past_due subscription and a newer active one: the active one is kept and the overdue one cancelled (its open invoice is not paid twice)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-09');
    await h.deliver('invoice.paid', s.inv.id);
    renew(h, s.sub, '2027-10', { status: 'open' });
    h.stripe.subscriptions.get(s.sub.id)!.status = 'past_due';
    const start = at('2027-10-08');
    const fresh = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    await h.deliver('customer.subscription.created', fresh.id);
    expect(h.stripe.subscriptions.get(fresh.id)!.status).toBe('active');
    expect(h.stripe.subscriptions.get(s.sub.id)!.status).toBe('canceled');
    expect(await activePlanFlag(h, creatorId)).toBe(true);
  });
});

describe('payments, verify 7: the first sale', () => {
  it('a new creator with no history at Stripe gets a plan page; one whose only subscriptions are canceled or incomplete_expired too', async () => {
    const a = await h.creator();
    await expect(startPlanCheckout(h.deps, { creatorId: a })).resolves.toMatchObject({ url: expect.stringMatching(/^https:\/\//) });
    const b = await h.creator();
    const s = await subscribe(h, b, '2027-11');
    h.stripe.subscriptions.get(s.sub.id)!.status = 'incomplete_expired';
    const start = at('2027-11-09');
    h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, status: 'canceled', periodStart: start, periodEnd: start + 30 * 86400 });
    await expect(startPlanCheckout(h.deps, { creatorId: b })).resolves.toMatchObject({ url: expect.stringMatching(/^https:\/\//) });
  });

  it('RISK: a creator whose only subscription is incomplete (a first payment not finished) cannot open a new plan page; they are sent to the portal (whether the portal can finish an incomplete first payment is not shown by the stand-in)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-12', { status: 'incomplete', invoiceStatus: 'open' });
    const e = await startPlanCheckout(h.deps, { creatorId }).catch((x) => x);
    expect(e).toBeInstanceOf(PaymentsError);
    expect(e.code).toBe('plan_needs_payment');
    expect(String(e.portalUrl)).toMatch(/^https:\/\/billing\.stripe\.com\//);
    void s;
  });
});
