// REQ-PROD-76 (docs/RTM.md): the balance is on every page; the plan, expiries and per-project spending are shown; each
// button opens the provider's hosted page; after a test payment the balance changes without a reload.
// Stripe is tests/helpers/stripe-standin.ts; its hosted pages (checkout.stripe.com, billing.stripe.com) are answered by
// the browser's route interception, and Stripe's signed notice is delivered to the app's /api/stripe/webhook.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { signStripePayload } from '../lib/payments';
import { startProject, startWebApp, waitStatus, WHSEC, PLAN_PRICE, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod76'); }, 600_000);
afterAll(async () => { await h?.close(); });

async function deliver(type: string, objectId: string): Promise<{ status: number; body: any }> {
  const body = JSON.stringify({ id: `evt_${randomBytes(10).toString('hex')}`, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), api_version: '2026-11-18.endive', data: { object: { id: objectId } } });
  const r = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripePayload(body, WHSEC) }, body });
  return { status: r.status, body: await r.json() };
}

const num = (t: string | null) => Number(String(t).replace(/[^0-9.-]/g, ''));

describe('REQ-PROD-76: credits and paying', () => {
  it('the balance on every page; Stripe\'s hosted pages from each button; the plan, expiries and spending; a payment shows without a reload', async () => {
    const s = await h.signedIn();
    const opened: string[] = [];
    await s.context.route(/^https:\/\/(checkout|billing)\.stripe\.com\/.*/, (route) => { opened.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Stripe stand-in page</h1>' }); });
    await h.give(s.creatorId, 50);
    const id = await startProject(s.page, h, { text: 'One to spend on.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);

    // The balance on every page.
    for (const p of ['/', `/projects/${id}`, '/credits']) {
      await s.page.goto(p);
      expect(await s.page.getByTestId('balance').textContent(), p).toMatch(/^Credits: -?\d+\.\d\d$/);
    }

    // Spending per project, by kind, in credits only.
    const row = s.page.locator('[data-testid=spending] tbody tr');
    expect(await row.count()).toBe(1);
    const cells = await row.locator('td').allTextContents();
    expect(cells[0]).toBe('One to spend on.');
    expect(num(cells[1])).toBeGreaterThan(0); // the agent's model calls
    expect(num(cells[4])).toBeGreaterThan(0); // screening
    expect(cells.join(' ')).not.toMatch(/\$|usd|USD/);

    // Subscribe: Stripe's hosted page opens.
    const before = num(await s.page.getByTestId('credits-balance').textContent());
    await s.page.getByRole('button', { name: /Subscribe to the plan/ }).click();
    await s.page.waitForURL(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_/);
    const sessionId = new URL(s.page.url()).pathname.split('/').pop()!;
    const co = await h.db.pool.query(`select kind, creator_id from public.payments_checkouts where stripe_session_id = $1`, [sessionId]);
    expect(co.rows[0]).toEqual({ kind: 'plan', creator_id: s.creatorId });

    // Stripe's side: the payment, the subscription, its paid invoice.
    const session = h.stripe.sessions.get(sessionId)!;
    const start = Math.floor(Date.now() / 1000) - 3600;
    const end = start + 30 * 86400;
    const sub = h.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, periodStart: start, periodEnd: end });
    const inv = h.stripe.addInvoice({ customer: session.customer, subscription: sub.id, amountPaid: 1900, currency: 'usd', lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: end }] });
    h.stripe.completeSession(sessionId, { paymentStatus: 'paid', subscription: sub.id });

    // Back on our page (Stripe sends the creator to /credits?returned=paid): nothing granted yet.
    await s.page.goto('/credits?returned=paid');
    await s.page.evaluate(() => { (window as any).__kept = 76; });
    expect(await s.page.getByRole('status').first().textContent()).toContain('as soon as the payment is confirmed');
    expect(num(await s.page.getByTestId('credits-balance').textContent())).toBe(before);
    // Stripe's notices arrive.
    expect((await deliver('customer.subscription.created', sub.id)).status).toBe(200);
    expect((await deliver('invoice.paid', inv.id)).status).toBe(200);
    await expect.poll(async () => num(await s.page.getByTestId('credits-balance').textContent()), { timeout: 15_000 }).toBe(before + 20_000);
    await expect.poll(async () => num(await s.page.getByTestId('balance').textContent()), { timeout: 15_000 }).toBe(before + 20_000);
    expect(await s.page.evaluate(() => (window as any).__kept)).toBe(76); // no reload
    // The plan and its renewal date; the plan credits and what carries over.
    await expect.poll(() => s.page.getByTestId('plan').textContent(), { timeout: 10_000 }).toContain('The monthly plan is active');
    const renews = new Date(end * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    expect(await s.page.getByTestId('renews').textContent()).toContain(renews);
    expect(num(await s.page.getByTestId('plan-credits').textContent())).toBeGreaterThanOrEqual(20_000);
    expect(await s.page.getByTestId('plan').textContent()).toContain('up to 5000 unused plan credits carry over');

    // Buy credits: Stripe's hosted page; then the purchase and its expiry.
    await s.page.getByRole('button', { name: /Buy 5000 credits/ }).click();
    await s.page.waitForURL(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_/);
    const packSession = new URL(s.page.url()).pathname.split('/').pop()!;
    h.stripe.completeSession(packSession, { paymentStatus: 'paid' });
    await s.page.goto('/credits?returned=paid');
    const mid = num(await s.page.getByTestId('credits-balance').textContent());
    expect((await deliver('checkout.session.completed', packSession)).status).toBe(200);
    await expect.poll(async () => num(await s.page.getByTestId('credits-balance').textContent()), { timeout: 15_000 }).toBe(mid + 5000);
    const rows = await s.page.locator('[data-testid=bought] tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '')));
    const bought = rows.find((r) => r[1] === '5000.00')!;
    expect(bought).toBeTruthy();
    const nextYear = new Date(); nextYear.setUTCFullYear(nextYear.getUTCFullYear() + 1);
    expect(bought[3]).toContain(String(nextYear.getUTCFullYear())); // bought credits expire 12 months on (BOUGHT_CREDITS_MONTHS)

    // Manage or cancel: Stripe's customer portal.
    await s.page.getByRole('button', { name: 'Manage or cancel the plan' }).click();
    await s.page.waitForURL(/^https:\/\/billing\.stripe\.com\//);
    expect(opened.filter((u) => u.startsWith('https://checkout.stripe.com/')).length).toBe(2);
    expect(opened.filter((u) => u.startsWith('https://billing.stripe.com/')).length).toBe(1);
  });
});
