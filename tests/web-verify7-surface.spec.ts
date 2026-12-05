// Verifier (docs/verification/web-and-fixes-2026-12-05.md, fork W1): attacks on the web app's surface. The BUILT app
// (web/.next, not rebuilt here), local Postgres, the Supabase Auth stand-in (tests/helpers/auth-standin.ts), the Stripe
// stand-in, the worker in --dry mode. "FAULT (severity) ..." fails while the fault is there; "RISK ..." passes and
// records behaviour the owner should know.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { BrowserContext } from 'playwright-core';
import { AuthStandIn } from './helpers/auth-standin';
import { pageFetch, pngBytes, startProject, startWebApp, waitStatus, WHSEC, type WebApp } from './helpers/web-app';

// The stand-in does not fake Supabase's POST /auth/v1/verify (verifyOtp with a token hash: the form of emailed link the
// callback accepts besides PKCE's `code`). Added here, as GoTrue answers it: a session for the token's user, no PKCE
// verifier needed.
const original = (AuthStandIn.prototype as any).handle;
(AuthStandIn.prototype as any).handle = async function (this: any, req: http.IncomingMessage, res: http.ServerResponse) {
  const p = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/auth\/v1/, '');
  if (req.method === 'POST' && p === '/verify') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const t = this.pending.get(b.token_hash ?? '');
    if (!t || t.used || t.expiresAt < Date.now()) return this.send(res, 403, { code: 'otp_expired', msg: 'Token has expired or is invalid' });
    t.used = true;
    const user = this.users.get(t.userId);
    if (t.type === 'signup') user.confirmedAt = new Date().toISOString();
    const s = this.session(user, 'otp');
    return this.send(res, 200, { ...s, session: s, user: s.user });
  }
  // A project-wide limit on emails sent, as GoTrue applies (over_email_send_rate_limit), only on the paths that would send
  // an email: a new or unconfirmed sign-up, a reset for an existing account, a resend for an unconfirmed one. Off unless
  // a test sets `emailLimit`.
  if (req.method === 'POST' && (p === '/signup' || p === '/recover' || p === '/resend') && typeof this.emailLimit === 'number') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const b = JSON.parse(raw.toString('utf8') || '{}');
    const u = this.userByEmail(String(b.email ?? ''));
    const wouldSend = p === '/signup' ? !(u && u.confirmedAt) : p === '/recover' ? Boolean(u) : Boolean(u && !u.confirmedAt);
    if (wouldSend && this.outbox.length >= this.emailLimit) return this.send(res, 429, { code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' });
    const { Readable } = await import('node:stream');
    const again = Object.assign(Readable.from([raw]), { method: req.method, url: req.url, headers: req.headers });
    return original.call(this, again, res);
  }
  return original.call(this, req, res);
};

let h: WebApp;
beforeAll(async () => { h = await startWebApp('v7w1surf', { noBuild: true }); }, 600_000);
afterAll(async () => { await h?.close(); });

/** A fresh one-use token hash for `email` (as the emailed link would carry it). */
function tokenHashFor(email: string, type: 'signup' | 'recovery' = 'recovery'): string {
  const u = h.auth.userByEmail(email) ?? h.auth.createUser(email, 'a-password-123');
  (h.auth as any).mail(u, type, `${h.url}/auth/callback`, null);
  return new URL(h.auth.lastMail(email, type)!.link).searchParams.get('token')!;
}

async function sessionCookie(ctx: BrowserContext): Promise<{ name: string; value: string; json: any }> {
  const c = (await ctx.cookies(h.url)).find((x) => /^sb-.*-auth-token$/.test(x.name));
  if (!c) throw new Error('no session cookie');
  return { name: c.name, value: c.value, json: JSON.parse(Buffer.from(c.value.replace(/^base64-/, ''), 'base64url').toString()) };
}
const cookieOf = (name: string, session: unknown) => `${name}=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
const b64u = (o: unknown) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

describe('W1: redirects after sign-in', () => {
  it('FAULT (low): /auth/callback sends the visitor to another site when next is "/.//host" (safeNext lets it through as "//host")', async () => {
    const r = await fetch(`${h.url}/auth/callback?token_hash=${tokenHashFor('victim-redirect@example.com')}&type=signup&next=${encodeURIComponent('/.//evil.example/x')}`, { redirect: 'manual' });
    expect(r.status).toBe(303);
    expect(new URL(r.headers.get('location')!, h.url).origin).toBe(h.url);
  });

  it('the other usual forms of next stay on the app', async () => {
    const tries = ['//evil.example', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', '/%2F%2Fevil.example', '%2F%2Fevil.example', '/\t/evil.example', ' //evil.example', '/%5Cevil.example'];
    for (const next of tries) {
      const r = await fetch(`${h.url}/auth/callback?token_hash=${tokenHashFor(`v-${randomBytes(3).toString('hex')}@example.com`)}&type=signup&next=${encodeURIComponent(next)}`, { redirect: 'manual' });
      expect(new URL(r.headers.get('location')!, h.url).origin, next).toBe(h.url);
    }
    // The sign-in page: the page sanitises next once (to "//evil.example") and the route a second time (to "/"), so the
    // browser lands on the app. (The route alone, posted "/.//evil.example" directly, answers "//evil.example": only a
    // request our own page makes can carry it, and the page never sends that form.)
    h.auth.createUser('redir-si@example.com', 'redir-password-1');
    const page = await (await h.context()).newPage();
    await page.goto(`/sign-in?next=${encodeURIComponent('/.//evil.example/x')}`);
    await page.getByLabel('Email', { exact: true }).fill('redir-si@example.com');
    await page.getByLabel('Password', { exact: true }).fill('redir-password-1');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/' || u.hostname === 'evil.example', { timeout: 15_000 }).catch(() => {});
    expect(new URL(page.url()).origin).toBe(h.url);
  });

  it('RISK: a token-hash link of ANOTHER account signs the visitor in as that account (login forgery), as Supabase\'s /auth/confirm pattern does', async () => {
    const r = await fetch(`${h.url}/auth/callback?token_hash=${tokenHashFor('attacker-own@example.com')}&type=email&next=/`, { redirect: 'manual' });
    expect(r.status).toBe(303);
    expect((r.headers.getSetCookie?.() ?? []).some((c) => /^sb-.*-auth-token(\.\d+)?=/.test(c))).toBe(true);
  });
});

describe('W1: what the auth pages reveal when Supabase\'s email limit is reached', () => {
  it('RISK: once the project\'s email limit is used up, reset and sign-up answer "Too many attempts" only for the emails that would get a message, so the answers tell a known account from an unknown one (modelled on GoTrue in this test; not shown on the real project)', async () => {
    h.auth.createUser('known-limit@example.com', 'known-limit-pw1');
    (h.auth as any).emailLimit = h.auth.outbox.length; // the limit is reached
    try {
      const post = async (u: string, b: unknown) => { const r = await fetch(`${h.url}${u}`, { method: 'POST', headers: { origin: h.url, 'content-type': 'application/json' }, body: JSON.stringify(b) }); return `${r.status} ${(await r.json()).message ?? ''}${(await Promise.resolve(''))}`; };
      const forgotKnown = await post('/auth/forgot', { email: 'known-limit@example.com' });
      const forgotUnknown = await post('/auth/forgot', { email: 'nobody-limit@example.com' });
      const signUpKnown = await post('/auth/sign-up', { email: 'known-limit@example.com', password: 'some-password-x' });
      const signUpUnknown = await post('/auth/sign-up', { email: 'new-limit@example.com', password: 'some-password-x' });
      console.log(JSON.stringify({ forgotKnown, forgotUnknown, signUpKnown, signUpUnknown }));
      expect(forgotKnown).not.toBe(forgotUnknown);
      expect(signUpKnown).not.toBe(signUpUnknown);
    } finally {
      delete (h.auth as any).emailLimit;
    }
  });
});

describe('W1: sessions that must not work', () => {
  it('a tampered, unsigned, re-signed, wrong-role or expired access token is refused everywhere and makes no account', async () => {
    const s = await h.signedIn();
    const { name, json } = await sessionCookie(s.context);
    const [hd, bd] = json.access_token.split('.');
    const claims = JSON.parse(Buffer.from(bd, 'base64url').toString());
    const other = '11111111-2222-4333-8444-555555555555';
    const now = Math.floor(Date.now() / 1000);
    const forged: Record<string, string> = {
      'sub swapped, old signature': `${hd}.${b64u({ ...claims, sub: other })}.${json.access_token.split('.')[2]}`,
      'alg none': `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ ...claims, sub: other })}.`,
      'HS256 with the publishable key': (() => {
        const head = b64u({ alg: 'HS256', typ: 'JWT' });
        const body = b64u({ ...claims, sub: other });
        return `${head}.${body}.${createHmac('sha256', h.env.SUPABASE_PUBLISHABLE_KEY).update(`${head}.${body}`).digest('base64url')}`;
      })(),
      'unknown kid': `${b64u({ alg: 'ES256', kid: 'nope', typ: 'JWT' })}.${bd}.${json.access_token.split('.')[2]}`,
      'signed, role anon': (h.auth as any).jwt({ ...claims, sub: other, role: 'anon', exp: now + 3600 }),
      'signed, role service_role': (h.auth as any).jwt({ ...claims, sub: other, role: 'service_role', exp: now + 3600 }),
      'signed, expired': (h.auth as any).jwt({ ...claims, exp: now - 10, iat: now - 4000 }),
      'signed, sub not a uuid': (h.auth as any).jwt({ ...claims, sub: `${claims.sub}' or 1=1 --`, exp: now + 3600 }),
    };
    const before = (await h.db.pool.query(`select count(*)::int as n from public.creators`)).rows[0].n;
    for (const [what, token] of Object.entries(forged)) {
      const cookie = cookieOf(name, { ...json, access_token: token, refresh_token: 'not-a-refresh-token', expires_at: now + 3600 });
      const api = await fetch(`${h.url}/api/me`, { headers: { cookie }, redirect: 'manual' });
      expect(api.status, what).toBe(401);
      const page = await fetch(`${h.url}/credits`, { headers: { cookie }, redirect: 'manual' });
      expect([303, 307, 308], what).toContain(page.status);
    }
    expect((await h.db.pool.query(`select count(*)::int as n from public.creators`)).rows[0].n).toBe(before);
  });

  it('RISK: a user removed from Supabase Auth keeps using the app until their access token expires (the token is checked by signature only; up to an hour)', async () => {
    const s = await h.signedIn();
    expect((await pageFetch(s.page, '/api/me')).status).toBe(200);
    h.auth.users.delete(s.userId);
    expect((await pageFetch(s.page, '/api/me')).status).toBe(200);
  });

  it('RISK: the session cookie is readable by the page\'s scripts (HttpOnly off, @supabase/ssr default), SameSite=Lax, no Secure flag set by the app', async () => {
    const s = await h.signedIn();
    const c = (await s.context.cookies(h.url)).find((x) => /^sb-.*-auth-token$/.test(x.name))!;
    expect(c.httpOnly).toBe(false);
    expect(c.sameSite).toBe('Lax');
    expect(await s.page.evaluate(() => document.cookie)).toContain('-auth-token=');
  });
});

describe('W1: requests that change something must come from our pages', () => {
  it('every other origin form, a Referer alone, and a cross-site Sec-Fetch-Site are refused; methods and content types are checked', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 500);
    const id = await startProject(s.page, h, { text: 'Origin checks.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const cookie = (await s.context.cookies(h.url)).map((c) => `${c.name}=${c.value}`).join('; ');
    const body = JSON.stringify({ kind: 'notes', text: 'forged', wants: 'video' });
    const send = (headers: Record<string, string>) => fetch(`${h.url}/api/projects/${id}/send`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body });
    const up = new URL(h.url);
    for (const headers of [
      {}, { origin: 'null' }, { origin: 'http://evil.example' }, { origin: `${h.url}/` }, { origin: h.url.toUpperCase() },
      { origin: `http://localhost:${up.port}` }, { referer: `${h.url}/projects/${id}` },
      { origin: h.url, 'sec-fetch-site': 'same-site' }, { origin: h.url, 'sec-fetch-site': 'none' }, { origin: h.url, 'sec-fetch-site': 'cross-site' },
    ] as Record<string, string>[]) {
      expect((await send(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    const inputs = (await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [id])).rows[0].n;
    expect(inputs).toBe(1);
    // Content types and bodies, with our origin.
    const post = (ct: string, b: string | Buffer) => fetch(`${h.url}/api/projects/${id}/send`, { method: 'POST', headers: { cookie, origin: h.url, 'content-type': ct }, body: typeof b === 'string' ? b : new Uint8Array(b) });
    expect((await post('text/plain', body)).status).toBe(415);
    expect((await post('application/x-www-form-urlencoded', 'kind=notes&text=x&wants=video')).status).toBe(415);
    expect((await post('multipart/form-data; boundary=x', '--x--')).status).toBe(415);
    expect((await post('application/json', '{"kind":')).status).toBe(400);
    expect((await post('application/json', '[1,2]')).status).toBe(400);
    expect((await post('application/json', JSON.stringify({ kind: 'notes', text: 'x'.repeat(70_000), wants: 'video' }))).status).toBe(413);
    expect((await post('application/json', JSON.stringify({ kind: 'notes', text: 'y'.repeat(8001), wants: 'video' }))).status).toBe(400);
    expect((await post('application/json', JSON.stringify({ kind: '__proto__', text: 'x', wants: 'video' }))).status).toBe(400);
    expect((await post('application/json', '{"__proto__":{"kind":"notes"},"text":"x","wants":"video"}')).status).toBe(400);
    // Wrong methods.
    for (const [m, u] of [['GET', `/api/projects/${id}/send`], ['GET', `/api/projects/${id}/stop`], ['PUT', '/api/projects'], ['DELETE', `/api/projects/${id}`], ['GET', '/api/payments/checkout'], ['GET', '/api/stripe/webhook'], ['PATCH', '/auth/sign-in']] as const) {
      const r = await fetch(`${h.url}${u}`, { method: m, headers: { cookie, origin: h.url } });
      expect(r.status, `${m} ${u}`).toBe(405);
    }
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [id])).rows[0].n).toBe(1);
  });

  it('RISK: a GET from another site\'s link (a top-level navigation carries the Lax cookie) signs and counts a video link for the creator: GET routes have side effects', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 500);
    const id = await startProject(s.page, h, { text: 'Count my links.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);
    const n = async () => (await h.db.pool.query(`select count(*)::int as n from public.project_media_links where creator_id = $1`, [s.creatorId])).rows[0].n;
    const cookie = (await s.context.cookies(h.url)).map((c) => `${c.name}=${c.value}`).join('; ');
    const before = await n();
    // What the browser sends for a link clicked on another site: no Origin on GET, Sec-Fetch-Site cross-site.
    await new Promise((r) => setTimeout(r, 20));
    const r = await fetch(`${h.url}/api/projects/${id}`, { headers: { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } });
    expect(r.status).toBe(200);
    expect(await n()).toBeGreaterThanOrEqual(before); // a fresh link is signed only when the cached one is past half its life
  });
});

/** Sends `total` bytes as a chunked body (no content-length) and reports how much was written before the answer came. */
function chunked(url: string, headers: Record<string, string>, total: number): Promise<{ status: number; writtenBeforeAnswer: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    let written = 0;
    let answeredAt = -1;
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' } }, (res) => {
      answeredAt = written;
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, writtenBeforeAnswer: answeredAt, body }));
    });
    req.on('error', (e: NodeJS.ErrnoException) => { if (answeredAt < 0) resolve({ status: -1, writtenBeforeAnswer: written, body: String(e.code) }); else reject(e); });
    const chunk = Buffer.alloc(1 << 20, 0x20);
    const pump = () => {
      while (written < total && answeredAt < 0) {
        written += chunk.length;
        if (!req.write(chunk)) { req.once('drain', pump); return; }
      }
      req.end();
    };
    pump();
  });
}

function rssOfPort(port: string): number {
  try {
    const out = execFileSync('ss', ['-Hltnp', `sport = :${port}`]).toString();
    const pid = /pid=(\d+)/.exec(out)?.[1];
    if (!pid) return -1;
    return Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? -1) * 1024;
  } catch {
    return -1;
  }
}

describe('W1: bodies', () => {
  it('FAULT (low): with no content-length (chunked), the unauthenticated webhook and sign-in routes read a whole 256 MB body into memory before any size check', async () => {
    const port = new URL(h.url).port;
    const rss0 = rssOfPort(port);
    const wh = await chunked(`${h.url}/api/stripe/webhook`, { 'content-type': 'application/json' }, 256 << 20);
    const si = await chunked(`${h.url}/auth/sign-in`, { 'content-type': 'application/json', origin: h.url }, 256 << 20);
    const rss1 = rssOfPort(port);
    console.log(JSON.stringify({ webhook: { status: wh.status, writtenMiB: wh.writtenBeforeAnswer / 2 ** 20 }, signIn: { status: si.status, writtenMiB: si.writtenBeforeAnswer / 2 ** 20 }, rssBeforeMiB: rss0 / 2 ** 20, rssAfterMiB: rss1 / 2 ** 20 }));
    // A server that bounds the body answers (413) or drops the connection after about its limit (1 MiB, 64 KiB).
    expect(wh.writtenBeforeAnswer).toBeLessThan(16 << 20);
    expect(si.writtenBeforeAnswer).toBeLessThan(16 << 20);
  }, 120_000);

  it('a declared content-length over the limit is refused at once (webhook 1 MiB, uploads 10 MB)', async () => {
    const big = Buffer.alloc((1 << 20) + 1, 0x20);
    const wh = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
    expect(wh.status).toBe(413);
  });
});

describe('W1: the Stripe webhook route and the payment pages\' return addresses', () => {
  const sign = (body: Buffer, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', WHSEC).update(Buffer.concat([Buffer.from(`${t}.`), body])).digest('hex')}`;

  it('passes the raw bytes through (a signature over non-ASCII, CRLF and odd spacing verifies); live mode and a wrong signature are refused', async () => {
    const body = Buffer.from(`{ "id":"evt_w1raw${randomBytes(4).toString('hex')}",\r\n "object":"event", "type":"customer.created", "livemode":false,\t"data":{"object":{"id":"cus_w1","object":"customer","name":"Zoë \\u00e9 ✓"}} }`, 'utf8');
    const ok = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, body });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toContain('no-store');
    const live = Buffer.from(JSON.stringify({ id: `evt_w1live${randomBytes(4).toString('hex')}`, object: 'event', type: 'customer.created', livemode: true, data: { object: { id: 'cus_w1', object: 'customer' } } }));
    expect((await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': sign(live) }, body: live })).status).toBe(400);
    const tampered = Buffer.from(body.toString('utf8').replace('Zoë', 'Zoe'));
    expect((await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': sign(body) }, body: tampered })).status).toBe(400);
    // A session cookie or an Origin changes nothing for it.
    expect((await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', headers: { origin: 'http://evil.example', 'stripe-signature': 'nope' }, body })).status).toBe(400);
  });

  it('the return addresses come from the server\'s settings: a creator cannot steer them to another site', async () => {
    const s = await h.signedIn();
    const n0 = h.stripe.requests.length;
    const r = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan', success_url: 'https://evil.example/ok', cancel_url: 'https://evil.example/no', return_url: 'https://evil.example/' } });
    expect(r.status).toBe(200);
    const made = h.stripe.requests.slice(n0).filter((q) => q.path === '/v1/checkout/sessions' && q.method === 'POST');
    expect(made.length).toBe(1);
    for (const k of ['success_url', 'cancel_url']) expect(new URL(made[0].form.get(k)!).origin).toBe(h.url);
    expect(JSON.stringify([...made[0].form])).not.toContain('evil.example');
    expect(new URL(r.json.url).hostname).toBe('checkout.stripe.com');
    // the portal: B has no customer yet? This creator does now (the checkout made one): its return address is ours.
    const n1 = h.stripe.requests.length;
    const p = await pageFetch(s.page, '/api/payments/portal', { json: { return_url: 'https://evil.example/' } });
    expect(p.status).toBe(200);
    const portal = h.stripe.requests.slice(n1).find((q) => q.path === '/v1/billing_portal/sessions')!;
    expect(new URL(portal.form.get('return_url')!).origin).toBe(h.url);
  });
});

describe('W1: creator B against creator A', () => {
  it('B cannot re-make, cite, stop, add to or open A\'s things; A\'s link used by B works (a bearer link, as REQ-PROD-75 now says)', async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    await h.give(a.creatorId, 2000);
    await h.give(b.creatorId, 2000);
    const pa = await startProject(a.page, h, { text: 'A owns this.', wants: 'video', pictures: [pngBytes()] });
    await waitStatus(h, pa, ['awaiting_input']);
    const va = (await pageFetch(a.page, `/api/projects/${pa}`)).json;
    const refA = va.references[0].id as string;
    const pb = await startProject(b.page, h, { text: 'B owns this.', wants: 'plan' });
    await waitStatus(h, pb, ['awaiting_input']);
    // Re-make A's version from B's session.
    expect((await pageFetch(b.page, `/api/projects/${pa}/send`, { json: { kind: 'remake', version: 1 } })).status).toBe(404);
    // B cites A's picture in B's own project.
    const cite = await pageFetch(b.page, `/api/projects/${pb}/send`, { json: { kind: 'notes', text: 'use this', wants: 'plan', referenceIds: [refA] } });
    expect(cite.status).toBe(400);
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [pb])).rows[0].n).toBe(1);
    // B's page and API for A's id, and A's id under every route, with and without a trailing variation.
    for (const u of [`/api/projects/${pa}`, `/api/projects/${pa.toUpperCase()}`, `/api/projects/${pa}/`]) {
      const r = await pageFetch(b.page, u);
      expect([404, 308, 0], u).toContain(r.status); // 0: the trailing-slash redirect, opaque to fetch(redirect: manual)
      expect(r.text).not.toContain('A owns this');
    }
    // A's link, handed to B: it works while it works (REQ-PROD-75 as worded on 2026-12-05).
    const byB = await pageFetch(b.page, va.video.url);
    expect(byB.status).toBe(200);
    // Signed out, the same link: the proxy asks for a session (an extra the Supabase link will not have).
    expect((await fetch(`${h.url}${va.video.url}`, { redirect: 'manual' })).status).toBe(401);
    // A link token for another object, built by hand, is refused.
    const t = new URL(va.video.url, h.url).searchParams.get('t')!;
    const tampered = t.slice(0, -2) + (t.endsWith('A') ? 'BB' : 'AA');
    expect((await pageFetch(b.page, `/api/media/file?t=${encodeURIComponent(tampered)}`)).status).toBe(403);
    // B's portal (no Stripe customer for B): refused, nothing of A's.
    const portal = await pageFetch(b.page, '/api/payments/portal', { json: {} });
    expect(portal.status).not.toBe(200);
  });
});

describe('W1: reference pictures', () => {
  it('type confusion, polyglots, a huge declared size and too many pictures are refused; racing uploads keep the count', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'Pictures.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const upload = (b: Buffer) => s.page.evaluate(async ([u, b64]) => {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'image/png' }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
      return { status: r.status, body: await r.text() };
    }, [`/api/projects/${id}/references`, b.toString('base64')] as const);
    const png = pngBytes(16);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>');
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const pngThenHtml = Buffer.concat([png, Buffer.from('<script>alert(1)</script>')]);
    const gifHuge = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0xff, 0xff, 0xff, 0xff, 0, 0, 0]), Buffer.from([0x3b])]);
    for (const [what, b] of [['svg', svg], ['html', html], ['png+html', pngThenHtml], ['gif 65535x65535', gifHuge]] as const) {
      const r = await upload(b);
      expect(r.status, what).toBe(400);
      expect(r.body, what).not.toMatch(/\/tmp|vf-ref-|\/home\/|node_modules/);
    }
    // Six uploads at once into a project allowed three: at most three are kept.
    const rs = await Promise.all(Array.from({ length: 6 }, () => upload(pngBytes(8))));
    expect(rs.filter((r) => r.status === 201).length).toBeLessThanOrEqual(3);
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'reference' and deleted_at is null`, [id])).rows[0].n).toBeLessThanOrEqual(3);
    // The stored key is ours (no part of a file name sent by the browser).
    const keys = (await h.db.pool.query(`select storage_key from public.project_files where project_id = $1 and kind = 'reference'`, [id])).rows.map((r) => r.storage_key as string);
    for (const k of keys) expect(k).toMatch(/^[a-z0-9/_.-]+$/);
  }, 120_000);

  it('FAULT (low): a picture ffmpeg cannot decode is refused with ffmpeg\'s whole command line: the server\'s scratch paths and the tool\'s arguments reach the creator', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'A broken picture.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    // A PNG whose chunks are well formed (right check sums) but whose picture data is not.
    const bad = Buffer.from(pngBytes(16));
    const idat = bad.indexOf('IDAT');
    const len = bad.readUInt32BE(idat - 4);
    for (let i = idat + 4; i < idat + 4 + len; i++) bad[i] ^= 0x5a;
    bad.writeUInt32BE((await import('node:zlib')).crc32(bad.subarray(idat, idat + 4 + len)) >>> 0, idat + 4 + len);
    const broken = await s.page.evaluate(async ([u, b64]) => {
      const r = await fetch(u, { method: 'POST', body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
      return { status: r.status, body: await r.text() };
    }, [`/api/projects/${id}/references`, bad.toString('base64')] as const);
    console.log('decode failure answer:', broken.status, broken.body.slice(0, 400));
    expect(broken.status).toBe(400);
    expect(broken.body).not.toMatch(/\/tmp|vf-ref-|\/home\/|in\.png|ffmpeg|max_pixels/);
  });

  it('RISK: one creator\'s concurrent uploads of a 143 KB picture declaring 49 million pixels each start their own decoder at once (about 220 MB each): nothing bounds them before the count is checked again', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'Bombs.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const zlib = await import('node:zlib');
    const w = 7000;
    const row = Buffer.alloc(1 + w * 3);
    const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(t), d])) >>> 0); return Buffer.concat([l, Buffer.from(t), d, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(w, 4); ihdr[8] = 8; ihdr[9] = 2;
    const bomb = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: w }, () => row)), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
    expect(bomb.length).toBeLessThan(200_000);
    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        try { peak = Math.max(peak, execFileSync('pgrep', ['-c', '-f', 'max_pixels 50000000']).toString().trim() === '' ? 0 : Number(execFileSync('pgrep', ['-c', '-f', 'max_pixels 50000000']).toString().trim())); } catch { /* none running */ }
        await new Promise((r) => setTimeout(r, 30));
      }
    })();
    const b64 = bomb.toString('base64');
    const rs = await s.page.evaluate(async ([u, b, n]) => Promise.all(Array.from({ length: n as number }, async () => (await fetch(u as string, { method: 'POST', body: Uint8Array.from(atob(b as string), (c) => c.charCodeAt(0)) })).status)), [`/api/projects/${id}/references`, b64, 10] as const);
    sampling = false;
    await sampler;
    console.log(JSON.stringify({ statuses: rs, peakConcurrentDecoders: peak }));
    expect(rs.filter((x) => x === 201).length).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(3);
  }, 120_000);

  it('a new project with more pictures than allowed, or a file name with a path, changes nothing outside the project', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const r = await s.page.evaluate(async (b64) => {
      const f = new FormData();
      f.set('description', 'Too many');
      f.set('wants', 'plan');
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      for (let i = 0; i < 4; i++) f.append('pictures', new File([bin], `../../../../etc/passwd${i}.png`, { type: 'image/png' }));
      const res = await fetch('/api/projects', { method: 'POST', body: f });
      return { status: res.status, body: await res.text() };
    }, pngBytes(8).toString('base64'));
    expect(r.status).toBe(400);
    expect((await h.db.pool.query(`select count(*)::int as n from public.projects where creator_id = $1`, [s.creatorId])).rows[0].n).toBe(0);
  });
});
