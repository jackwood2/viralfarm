// REQ-PROD-39 (docs/RTM.md): signed out, an app page redirects to sign-in and an API route returns unauthenticated with
// no data; sign-in, sign-up, callback, password-reset and webhook routes stay reachable.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWebApp, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod39', { worker: 'none' }); }, 600_000);
afterAll(async () => { await h?.close(); });

const SOME_ID = '0b0e0f0a-1111-4222-8333-444455556666';
// '/' is not here: signed out, it shows the public landing page (REQ-PROD-83, tests/req-prod-83.spec.ts).
const PAGES = ['/credits', `/projects/${SOME_ID}`];
const API: [string, string][] = [
  ['GET', '/api/me'], ['GET', '/api/credits'], ['GET', '/api/projects'], ['POST', '/api/projects'],
  ['GET', `/api/projects/${SOME_ID}`], ['POST', `/api/projects/${SOME_ID}/send`], ['POST', `/api/projects/${SOME_ID}/stop`],
  // The local store's signed-link route (the earlier /api/media/video and /api/media/reference were removed in 7c6ab58;
  // their paths are now no route at all, like the last line).
  ['POST', `/api/projects/${SOME_ID}/references`], ['GET', '/api/media/file?t=x'],
  ['POST', '/api/payments/checkout'], ['POST', '/api/payments/portal'],
  ['GET', '/api/no-such-route'], ['GET', `/api/media/video?p=${SOME_ID}&f=${SOME_ID}&e=1&s=x`],
];

describe('REQ-PROD-39: signed out, nothing but the sign-in pages and the webhook', () => {
  it('every app page sends a signed-out visitor to sign-in', async () => {
    for (const p of PAGES) {
      const r = await fetch(`${h.url}${p}`, { redirect: 'manual' });
      expect([303, 307, 308], p).toContain(r.status);
      expect(new URL(r.headers.get('location')!, h.url).pathname, p).toBe('/sign-in');
    }
    // in a browser too
    const page = await (await h.context()).newPage();
    await page.goto('/credits');
    expect(new URL(page.url()).pathname).toBe('/sign-in');
    expect(await page.getByRole('heading', { level: 1 }).textContent()).toContain('Sign in');
  });

  it('every API route answers 401 with no data, with no cookie and with a forged one', async () => {
    const forged = 'sb-127-auth-token=base64-' + Buffer.from(JSON.stringify({ access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.x', refresh_token: 'x', expires_at: 9999999999 })).toString('base64url');
    for (const cookie of [undefined, forged]) {
      for (const [method, p] of API) {
        const r = await fetch(`${h.url}${p}`, { method, redirect: 'manual', headers: { origin: h.url, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: method === 'POST' ? '{}' : undefined });
        expect(r.status, `${method} ${p}`).toBe(401);
        expect(await r.json(), `${method} ${p}`).toEqual({ error: 'Please sign in.' });
      }
    }
  });

  it('the sign-in, sign-up, forgot and reset pages, the callback and the webhook stay reachable', async () => {
    for (const p of ['/sign-in', '/sign-up', '/forgot-password', '/reset-password', '/auth/error']) {
      const r = await fetch(`${h.url}${p}`, { redirect: 'manual' });
      expect(r.status, p).toBe(200);
    }
    const cb = await fetch(`${h.url}/auth/callback?code=not-a-real-code`, { redirect: 'manual' });
    expect(cb.status).toBe(303);
    expect(new URL(cb.headers.get('location')!).pathname).toBe('/auth/error');
    // The webhook answers by its signature, not by a session: an unsigned notice is refused 400, not 401.
    const wh = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"evt_x"}' });
    expect(wh.status).toBe(400);
    expect((await wh.json()).error).toBe('signature');
    // The sign-in route itself answers a signed-out request.
    const si = await fetch(`${h.url}/auth/sign-in`, { method: 'POST', headers: { origin: h.url, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'nobody@example.com', password: 'whatever-1234' }) });
    expect(si.status).toBe(400);
    expect((await si.json()).error).toBe('The email or password is not right.');
  });
});
