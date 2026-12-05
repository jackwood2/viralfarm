// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B1): the web app's use of
// lib/payments after e07c0b8. The BUILT app (tests/helpers/web-app.ts: Supabase Auth and Stripe are stand-ins, local
// Postgres, a login that may only become service_role), no worker. "FAULT (severity) ..." fails now; "RISK ..." passes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { signStripePayload } from '../lib/payments';
import { startWebApp, pageFetch, WHSEC, PLAN_PRICE, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('pv7b1web', { worker: 'none' }); }, 600_000);
afterAll(async () => { await h?.close(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deliver(type: string, objectId: string): Promise<{ status: number; body: any }> {
  const body = JSON.stringify({ id: `evt_${randomBytes(10).toString('hex')}`, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), api_version: '2026-11-18.endive', data: { object: { id: objectId } } });
  const r = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripePayload(body, WHSEC) }, body });
  return { status: r.status, body: await r.json() };
}

describe('payments, verify 7, through the web app', () => {
  it('FAULT (low): a creator whose plan is overdue (past_due) who presses Subscribe gets "Something went wrong on our side" (500), not the portal that lib/payments hands back', async () => {
    const s = await h.signedIn();
    const first = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } });
    expect(first.status).toBe(200);
    const sessionId = String(first.json.url).match(/cs_test_[0-9a-f]+/)![0];
    const session = h.stripe.sessions.get(sessionId)!;
    const start = Math.floor(Date.now() / 1000) - 40 * 86400;
    const sub = h.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, status: 'past_due', periodStart: start, periodEnd: start + 30 * 86400 });
    h.stripe.completeSession(sessionId, { paymentStatus: 'paid', subscription: sub.id });
    await deliver('customer.subscription.updated', sub.id);
    const r = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } });
    expect({ status: r.status, body: r.json }, 'an overdue creator should be sent to the portal (or told plainly to pay there), not given a server error').not.toMatchObject({ status: 500 });
    expect(String(r.json?.url ?? r.json?.portalUrl ?? '')).toMatch(/^https:\/\/billing\.stripe\.com\//);
  });

  it('FAULT (medium): one signed-in creator pressing Subscribe many times at once stalls every other creator\'s pages while Stripe answers (one pool, connections held through Stripe calls)', async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    expect((await pageFetch(a.page, '/api/payments/checkout', { json: { kind: 'plan' } })).status).toBe(200);
    // A Stripe answering in a quarter of a second (it is often slower).
    const st = h.stripe as unknown as { handle: (req: unknown, res: unknown) => Promise<void> };
    const orig = st.handle.bind(h.stripe);
    st.handle = async (req, res) => { await sleep(250); return orig(req, res); };
    try {
      const t0 = Date.now();
      expect((await pageFetch(b.page, '/api/credits')).status).toBe(200);
      const quiet = Date.now() - t0;
      // A script with A's own session cookie (a browser would send at most six at a time to one host).
      const cookie = (await a.context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
      const one = () => fetch(`${h.url}/api/payments/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.url, cookie }, body: '{"kind":"plan"}' }).then((r) => r.status).catch(() => 0);
      const clicks = Promise.all(Array.from({ length: 16 }, one));
      await sleep(600);
      const t1 = Date.now();
      const other = await pageFetch(b.page, '/api/credits');
      const busy = Date.now() - t1;
      const statuses = await clicks;
      expect(other.status).toBe(200);
      expect(statuses.filter((x) => x === 200).length).toBeGreaterThan(0);
      expect(busy, `creator B's credits page took ${busy} ms (alone: ${quiet} ms) while creator A sent Subscribe 16 times at once`).toBeLessThan(Math.max(2000, quiet * 5));
    } finally {
      st.handle = orig;
    }
  });
});
