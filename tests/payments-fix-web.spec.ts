// Implementer, fix round of 2026-12-05 (docs/handover/fix-web-payments.md), item 1: no database connection or lock is
// held across a request to Stripe (docs/verification/web-and-fixes-2026-12-05.md, B1 new fault 1). The per-creator
// guard is a claim with an expiry (lib/payments/claim.ts, migration 20261205070000); every request to Stripe has a
// timeout and the work's requests a deadline; a creator may open only CHECKOUT_LIMIT payment pages per window.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { paymentsHarness, subscribe, PLAN_PRICE, at, type PaymentsHarness } from './helpers/payments';
import { STANDIN_KEY } from './helpers/stripe-standin';
import { settleDuplicates } from '../lib/payments/subscriptions';
import { StripeApiError } from '../lib/payments';
import {
  startPlanCheckout, startPackCheckout, ensureCustomer, StripeClient, claimCreator, releaseClaim, ClaimBusyError, CheckoutLimitError,
  readCheckoutLimit, type PaymentsDeps,
} from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('pfixweb')));
afterAll(async () => h?.close());

type Handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>;
function wrapStripe(wrap: (orig: Handler) => Handler): () => void {
  const s = h.stripe as unknown as { handle: Handler };
  const orig = s.handle.bind(h.stripe);
  s.handle = wrap(orig);
  return () => { s.handle = orig; };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const claimRow = async (creatorId: string) => (await h.t.pool.query(`select holder, held_until, opens from payments_creator_claims where creator_id = $1`, [creatorId])).rows[0];

describe('the plan page holds nothing of the database while Stripe answers', () => {
  it('with a pool of two and Stripe answering in 300 ms, six presses of one creator leave the pool free for everyone else; all six are answered', async () => {
    const pool = new pg.Pool({ connectionString: h.t.url, max: 2 });
    pool.on('error', () => {});
    const deps: PaymentsDeps = { ...h.deps, db: pool };
    const creatorId = await h.creator();
    await ensureCustomer(deps, creatorId);
    const restore = wrapStripe((orig) => async (req, res) => { await sleep(300); return orig(req, res); });
    try {
      const presses = Array.from({ length: 6 }, () => startPlanCheckout(deps, { creatorId }).then(() => 'opened', (e) => e.code));
      const waits: number[] = [];
      for (let i = 0; i < 5; i++) {
        await sleep(300);
        const t0 = Date.now();
        await pool.query('select 1');
        waits.push(Date.now() - t0);
      }
      const outcomes = await Promise.all(presses);
      expect(Math.max(...waits), `another creator's statements waited ${waits.join(', ')} ms`).toBeLessThan(300);
      // One after the other under the claim (each about seven Stripe requests): the later ones run out of their wait.
      expect(outcomes.filter((o) => o === 'opened').length).toBeGreaterThan(0);
      expect(outcomes.every((o) => o === 'opened' || o === 'busy')).toBe(true);
      // Exactly one plan page of theirs stays open at Stripe.
      expect([...h.stripe.sessions.values()].filter((s) => s.client_reference_id === creatorId && s.status === 'open').length).toBe(1);
    } finally {
      restore();
      await pool.end();
    }
    expect((await claimRow(creatorId)).holder).toBeNull();
  }, 60_000);

  it('a Stripe that never answers: each request ends at its timeout, the page fails, the claim is given back and the next press opens a page', async () => {
    const creatorId = await h.creator();
    await ensureCustomer(h.deps, creatorId);
    const slowClient = new StripeClient({ secretKey: STANDIN_KEY, apiBase: h.stripe.url, timeoutMs: 400 });
    let hang = true;
    const restore = wrapStripe((orig) => async (req, res) => { if (hang && (req.url ?? '').startsWith('/v1/subscriptions')) return; return orig(req, res); });
    try {
      const t0 = Date.now();
      await expect(startPlanCheckout({ ...h.deps, stripe: slowClient }, { creatorId })).rejects.toMatchObject({ code: 'stripe' });
      expect(Date.now() - t0).toBeLessThan(3000);
      expect((await claimRow(creatorId)).holder).toBeNull();
      hang = false;
      const p = await startPlanCheckout({ ...h.deps, stripe: slowClient }, { creatorId });
      expect(h.stripe.sessions.get(p.sessionId)!.status).toBe('open');
    } finally {
      restore();
    }
  });

  it('the work\'s Stripe requests share one deadline: a request is not sent once it has passed', async () => {
    const c = new StripeClient({ secretKey: STANDIN_KEY, apiBase: h.stripe.url }).within(0);
    const before = h.stripe.requests.length;
    await expect(c.request('GET', '/v1/subscriptions', { limit: 1 })).rejects.toMatchObject({ code: 'stripe' });
    expect(h.stripe.requests.length).toBe(before);
  });
});

describe('the claim', () => {
  it('while another holds the creator\'s claim, the plan page waits (holding nothing), then opens; past its wait it is refused as busy', async () => {
    const creatorId = await h.creator();
    await ensureCustomer(h.deps, creatorId);
    const token = await claimCreator(h.t.pool, undefined, creatorId, { waitMs: 100 });
    // Another holder cannot take it.
    await expect(claimCreator(h.t.pool, undefined, creatorId, { waitMs: 200 })).rejects.toBeInstanceOf(ClaimBusyError);
    let opened = false;
    const p = startPlanCheckout(h.deps, { creatorId }).then((r) => ((opened = true), r));
    await sleep(500);
    expect(opened).toBe(false);
    await releaseClaim(h.t.pool, undefined, creatorId, token);
    expect((await p).url).toMatch(/^https:\/\//);
  });

  it('a holder that died: its claim is taken over once it expires', async () => {
    const creatorId = await h.creator();
    await claimCreator(h.t.pool, undefined, creatorId, { waitMs: 100, holdSeconds: 1 });
    await expect(claimCreator(h.t.pool, undefined, creatorId, { waitMs: 100 })).rejects.toBeInstanceOf(ClaimBusyError);
    await sleep(1100);
    const t = await claimCreator(h.t.pool, undefined, creatorId, { waitMs: 100 });
    expect((await claimRow(creatorId)).holder).toBe(t);
  });

  it('a claim that ran out while Stripe was asked: nothing is recorded and the page Stripe made is expired again', async () => {
    const creatorId = await h.creator();
    await ensureCustomer(h.deps, creatorId);
    // While the page is being made, the claim is taken from under it (as if it had expired and another took it).
    const restore = wrapStripe((orig) => async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        await h.t.pool.query(`update payments_creator_claims set holder = gen_random_uuid(), held_until = now() + interval '1 minute' where creator_id = $1`, [creatorId]);
      }
      return orig(req, res);
    });
    try {
      await expect(startPlanCheckout(h.deps, { creatorId })).rejects.toMatchObject({ code: 'busy' });
    } finally {
      restore();
    }
    const mine = [...h.stripe.sessions.values()].filter((s) => s.client_reference_id === creatorId);
    expect(mine.length).toBe(1);
    expect(mine[0].status).toBe('expired');
    expect((await h.t.pool.query(`select count(*)::int as n from payments_checkouts where creator_id = $1`, [creatorId])).rows[0].n).toBe(0);
  });

  it('a notice that settles a second subscription takes the claim only while it asks Stripe; Stripe refusing the cancel gives it back (500, delivered again later)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-03');
    const start = at('2027-03-07');
    h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    const restore = wrapStripe((orig) => async (req, res) => {
      if (req.method === 'DELETE') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"type":"api_error","message":"down"}}'); return; }
      return orig(req, res);
    });
    try {
      expect((await h.deliver('invoice.paid', s.inv.id)).status).toBe(500);
    } finally {
      restore();
    }
    expect((await claimRow(creatorId)).holder).toBeNull();
    expect((await h.deliver('invoice.paid', s.inv.id)).body.outcome).toBe('granted');
    expect((await claimRow(creatorId)).holder).toBeNull();
  });
});

describe('how often a creator may open a payment page', () => {
  it('CHECKOUT_LIMIT pages per window, plan and packs together; the next is refused with the seconds to wait; another creator is not affected', async () => {
    const env = { ...h.env, CHECKOUT_LIMIT: '3', CHECKOUT_LIMIT_WINDOW_SECONDS: '120' };
    const deps: PaymentsDeps = { ...h.deps, env };
    const a = await h.creator();
    const b = await h.creator();
    for (let i = 0; i < 3; i++) await startPlanCheckout(deps, { creatorId: a });
    const e = await startPlanCheckout(deps, { creatorId: a }).catch((x) => x);
    expect(e).toBeInstanceOf(CheckoutLimitError);
    expect(e.code).toBe('rate_limited');
    expect(e.retryAfterSeconds).toBeGreaterThan(100);
    expect(e.retryAfterSeconds).toBeLessThanOrEqual(120);
    // A pack counts too (refused by the limit before anything else is asked of Stripe).
    const n0 = h.stripe.requests.length;
    await h.t.pool.query(`update payments_creator_claims set opens = 3 where creator_id = $1`, [a]);
    expect(await startPackCheckout({ ...deps }, { creatorId: a, packKey: 'small' }).catch((x) => x.code)).toMatch(/no_paid_plan|rate_limited/);
    expect(h.stripe.requests.slice(n0).filter((r) => r.method === 'POST' && r.path === '/v1/checkout/sessions')).toEqual([]);
    expect((await startPlanCheckout(deps, { creatorId: b })).url).toMatch(/^https:\/\//);
    // A new window: allowed again.
    await h.t.pool.query(`update payments_creator_claims set window_started_at = now() - interval '121 seconds' where creator_id = $1`, [a]);
    expect((await startPlanCheckout(deps, { creatorId: a })).url).toMatch(/^https:\/\//);
    expect((await claimRow(a)).opens).toBe(1);
  });

  it('the limit\'s settings: defaults 10 per 600 s; anything but a whole number in range is refused', () => {
    expect(readCheckoutLimit({})).toEqual({ limit: 10, windowSeconds: 600 });
    expect(readCheckoutLimit({ CHECKOUT_LIMIT: '4', CHECKOUT_LIMIT_WINDOW_SECONDS: '60' })).toEqual({ limit: 4, windowSeconds: 60 });
    for (const bad of ['0', '-1', '1.5', 'x', '100000']) expect(() => readCheckoutLimit({ CHECKOUT_LIMIT: bad })).toThrow(/CHECKOUT_LIMIT/);
  });
});

describe('cancelling a second subscription: each of the two checks on its own (mutation survivors S6, S7 of the Verifier)', () => {
  async function twoSubscriptions() {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-05');
    const start = at('2027-05-07');
    const dup = h.stripe.addSubscription({ customer: s.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 });
    return { creatorId, s, dup };
  }

  it('Stripe refuses the cancel and the subscription is still live: Stripe\'s own error is passed on (not taken as cancelled), the notice answers 500 and records nothing cancelled', async () => {
    const { s, dup, creatorId } = await twoSubscriptions();
    const restore = wrapStripe((orig) => async (req, res) => {
      if (req.method === 'DELETE') { res.writeHead(402, { 'content-type': 'application/json' }); res.end('{"error":{"type":"card_error","code":"refused_here","message":"no"}}'); return; }
      return orig(req, res);
    });
    try {
      const e = await settleDuplicates(h.client, s.customer).catch((x) => x);
      expect(e).toBeInstanceOf(StripeApiError);
      expect(e.status).toBe(402);
      expect((await h.deliver('invoice.paid', s.inv.id)).status).toBe(500);
    } finally {
      restore();
    }
    expect(h.stripe.subscriptions.get(dup.id)!.status).toBe('active');
    const stored = await h.t.pool.query(`select status from payments_subscriptions where stripe_subscription_id = $1`, [dup.id]);
    expect(stored.rows.map((r) => r.status)).not.toContain('canceled');
    expect((await h.t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'plan_grant'`, [creatorId])).rows[0].n).toBe(0);
  });

  it('Stripe answers the cancel with 200 but the subscription is not cancelled: refused (it would go on charging), nothing recorded as cancelled', async () => {
    const { s, dup } = await twoSubscriptions();
    const restore = wrapStripe((orig) => async (req, res) => {
      if (req.method === 'DELETE') {
        const sub = h.stripe.subscriptions.get(dup.id)!;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...sub, status: 'active' }));
        return;
      }
      return orig(req, res);
    });
    try {
      await expect(settleDuplicates(h.client, s.customer)).rejects.toThrow(/did not cancel/);
      expect((await h.deliver('invoice.paid', s.inv.id)).status).toBe(500);
    } finally {
      restore();
    }
    const stored = await h.t.pool.query(`select status from payments_subscriptions where stripe_subscription_id = $1`, [dup.id]);
    expect(stored.rows.map((r) => r.status)).not.toContain('canceled');
    expect((await alertsOfDup(s.customer)).length).toBe(0);
  });

  async function alertsOfDup(customer: string) {
    return (await h.t.pool.query(`select detail from alerts where kind = 'payment_second_subscription' and detail::text like $1`, [`%${customer}%`])).rows;
  }
});
