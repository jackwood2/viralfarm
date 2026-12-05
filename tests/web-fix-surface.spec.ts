// Implementer, fix round of 2026-12-05 (docs/handover/fix-web-payments.md): the web app after the faults of
// docs/verification/web-and-fixes-2026-12-05.md (A1, A2, B1) were fixed. The BUILT app (tests/helpers/web-app.ts; set
// VF_WEB_DIST_DIR to build and serve a folder of its own), local Postgres, the Auth and Stripe stand-ins, the --dry worker.
//   item 2  an overdue plan: the portal, not a 500; the payment page's limits as plain answers
//   item 3  `next` accepted only as a same-origin path, by parsing
//   item 4  every body bounded by its route's need before it is read; the origin and the session first
//   item 5  no internal path, command line or stack in any answer; the detail in the team's log and alerts
//   item 6  the polling limit per creator, and polls that cost one query when nothing changed
//   item 7  the security headers on every route, and a content security policy the pages run under
//   item 9  mutation survivors of the Verifier's runs: the secret check, the origin checks of three routes, a refusal
//           reported as sent
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { pageFetch, pngBytes, startProject, startWebApp, waitStatus, PLAN_PRICE, type WebApp } from './helpers/web-app';
import { safeNext } from '../web/server/auth';
import { plainForCreator } from '../web/server/plain';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('fixsurf', { env: { CHECKOUT_LIMIT: '4', CHECKOUT_LIMIT_WINDOW_SECONDS: '600' } }); }, 600_000);
afterAll(async () => { await h?.close(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends `total` bytes with no length (chunked); how much was written when the answer came. */
function chunked(url: string, headers: Record<string, string>, total: number): Promise<{ status: number; writtenBeforeAnswer: number }> {
  return new Promise((resolve) => {
    const u = new URL(url);
    let written = 0;
    let answeredAt = -1;
    const req = http.request({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' } }, (res) => {
      answeredAt = written;
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, writtenBeforeAnswer: answeredAt }));
    });
    req.on('error', () => { if (answeredAt < 0) resolve({ status: -1, writtenBeforeAnswer: written }); });
    const chunk = Buffer.alloc(256 * 1024, 0x20);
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

const cookieOf = async (s: { context: import('playwright-core').BrowserContext }) => (await s.context.cookies()).map((k) => `${k.name}=${k.value}`).join('; ');
const alertsOfKind = async (kind: string) => (await h.db.pool.query(`select detail from public.alerts where kind = $1 order by id`, [kind])).rows.map((r) => r.detail);

describe('item 7: the security headers, on every route', () => {
  it('pages, API answers (with and without a body), redirects, refusals, the webhook and static files carry them; pages and routes are never cached', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const cookie = await cookieOf(s);
    const id = await startProject(s.page, h, { text: 'Headers.', wants: 'plan' });
    const asked: [string, RequestInit][] = [
      ['/sign-in', {}], ['/sign-up', {}], ['/forgot-password', {}], ['/reset-password', {}], ['/auth/error', {}],
      ['/', { headers: { cookie } }], ['/credits', { headers: { cookie } }], [`/projects/${id}`, { headers: { cookie } }],
      ['/credits', {}], // a redirect to sign-in
      ['/api/me', { headers: { cookie } }], ['/api/projects', { headers: { cookie } }], [`/api/projects/${id}`, { headers: { cookie } }],
      ['/api/credits', { headers: { cookie } }], ['/api/me', {}], ['/api/no-such-route', { headers: { cookie } }],
      [`/api/projects/${id}/send`, { method: 'POST', headers: { cookie, origin: h.url, 'content-type': 'application/json' }, body: '{"kind":"answer","text":"x","wants":"plan"}' }],
      [`/api/projects/${id}/stop`, { method: 'POST', headers: { cookie, origin: 'http://evil.example' } }],
      ['/api/payments/checkout', { method: 'POST', headers: { cookie, origin: h.url, 'content-type': 'application/json' }, body: '{"kind":"nope"}' }],
      ['/auth/sign-in', { method: 'POST', headers: { origin: h.url, 'content-type': 'application/json' }, body: '{"email":"x@example.com","password":"wrong-password"}' }],
      ['/auth/signout', { method: 'POST', headers: { cookie: 'x=1', origin: h.url } }],
      ['/auth/callback?code=nope', {}],
      ['/api/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
    ];
    for (const [u, init] of asked) {
      const r = await fetch(`${h.url}${u}`, { redirect: 'manual', ...init });
      const where = `${init.method ?? 'GET'} ${u} (${r.status})`;
      const csp = r.headers.get('content-security-policy') ?? '';
      expect(csp, where).toMatch(/frame-ancestors 'none'/);
      expect(csp, where).not.toMatch(/unsafe-inline/);
      expect(r.headers.get('strict-transport-security'), where).toMatch(/^max-age=\d{7,}; includeSubDomains$/);
      expect(r.headers.get('x-content-type-options'), where).toBe('nosniff');
      expect(r.headers.get('x-frame-options'), where).toBe('DENY');
      expect(r.headers.get('referrer-policy'), where).toBe('same-origin');
      expect(r.headers.get('cache-control') ?? '', where).toMatch(/no-store/);
      const type = r.headers.get('content-type') ?? '';
      // Under /api/ every answer is data (a 404 page of Next's too): the strictest policy.
      if (type.startsWith('text/html') && !u.startsWith('/api/')) {
        expect(csp, where).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{16,}' 'strict-dynamic'/);
        expect(csp, where).toMatch(/default-src 'self'/);
        expect(csp, where).toMatch(/style-src 'self'(;|$)/);
        expect(csp, where).toMatch(/object-src 'none'/);
        expect(csp, where).toMatch(/base-uri 'none'/);
        expect(csp, where).toMatch(/form-action 'self'/);
        expect(csp, where).toContain(`connect-src 'self' ${new URL(h.env.SUPABASE_URL).origin}`);
        expect(csp, where).toContain(`media-src 'self' ${new URL(h.env.SUPABASE_URL).origin}`);
        // Every script Next.js put in the page carries this request's nonce.
        if (r.status === 200) {
          const nonce = /'nonce-([^']+)'/.exec(csp)![1];
          const html = await r.text();
          const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
          expect(scripts.length, where).toBeGreaterThan(0);
          for (const tag of scripts) expect(tag, where).toContain(`nonce="${nonce}"`);
        }
      } else if (type.startsWith('application/json') || u.startsWith('/api/')) {
        expect(csp, where).toBe(`default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
      } else {
        // a redirect: no body; either policy (the page's, or the data's on /api/) holds frame-ancestors 'none' (above)
        expect([301, 302, 303, 307, 308], where).toContain(r.status);
      }
    }
    // A fresh nonce for every request.
    const n1 = (await fetch(`${h.url}/sign-in`)).headers.get('content-security-policy');
    const n2 = (await fetch(`${h.url}/sign-in`)).headers.get('content-security-policy');
    expect(n1).not.toBe(n2);
    // Next's static files: the headers that need no nonce; cached as Next decides (they are the same for everyone).
    const html = await (await fetch(`${h.url}/sign-in`)).text();
    const asset = /src="(\/_next\/static\/[^"]+\.js)"/.exec(html)![1];
    const a = await fetch(`${h.url}${asset}`);
    expect(a.status).toBe(200);
    expect(a.headers.get('x-content-type-options')).toBe('nosniff');
    expect(a.headers.get('strict-transport-security')).toMatch(/^max-age=/);
  });

  it('the pages work under the policy: signing in, the projects, a project with its video, the credits page; no violation reported', async () => {
    const ctx = await h.context();
    await ctx.addInitScript(() => {
      (window as any).__violations = [];
      document.addEventListener('securitypolicyviolation', (e) => (window as any).__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    const email = `csp-${randomBytes(4).toString('hex')}@example.com`;
    h.auth.createUser(email, 'csp-password-1');
    const page = await ctx.newPage();
    const violations: string[] = [];
    page.on('console', (m) => { if (/Content.Security.Policy|Refused to/i.test(m.text())) violations.push(m.text()); });
    await page.goto('/sign-in');
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill('csp-password-1');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);
    const creatorId = (await h.creatorIdOf(h.auth.userByEmail(email)!.id))!;
    await h.give(creatorId, 2000);
    const id = await startProject(page, h, { text: 'A film under the policy.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);
    await page.goto(`/projects/${id}`);
    await expect.poll(() => page.getByTestId('video').count(), { timeout: 15_000 }).toBe(1);
    // The video plays from its link (media-src).
    await expect.poll(() => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement | null)?.readyState ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
    // React ran (the page's own script): the answer box reacts.
    expect(await page.getByRole('button').count()).toBeGreaterThan(0);
    await page.goto('/credits');
    expect(await page.getByTestId('credits-balance').textContent()).toBeTruthy();
    await page.goto('/');
    const fromPage = await page.evaluate(() => (window as any).__violations as string[]);
    expect([...violations, ...fromPage]).toEqual([]);
  });
});

describe('item 3: where the creator goes after signing in', () => {
  it('safeNext keeps only paths that resolve to this app again, by parsing', () => {
    const o = 'http://app.example:3000';
    for (const bad of ['/.//evil.example/x', '//evil.example', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', '/\t/evil.example',
      ' //evil.example', '/a/../..//evil.example', '/..//evil', '\\\\evil', 'http://app.example:3000.evil.example/', 'http://app.example:3001/', 7, null, '/'.padEnd(600, 'a')]) {
      expect(safeNext(bad, o), String(bad)).toBe('/');
    }
    for (const [good, want] of [['/projects/abc?x=1', '/projects/abc?x=1'], ['/reset-password', '/reset-password'], ['/%2F%2Fevil.example', '/%2F%2Fevil.example'], [`${o}/credits`, '/credits'], ['/credits#frag', '/credits']]) {
      expect(safeNext(good, o), String(good)).toBe(want);
      expect(new URL(safeNext(good, o), o).origin).toBe(o);
    }
  });

  it('the sign-in route never sends anyone to another site, whatever `next` holds (the callback: web-verify7-surface)', async () => {
    for (const next of ['/.//evil.example/x', '/./\\evil.example', '/%2e//evil.example', '//evil.example']) {
      const email = `si-${randomBytes(3).toString('hex')}@example.com`;
      h.auth.createUser(email, 'si-password-1');
      const si = await fetch(`${h.url}/auth/sign-in`, { method: 'POST', headers: { origin: h.url, 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'si-password-1', next }) });
      const j = await si.json();
      expect(si.status, next).toBe(200);
      expect(j.next, next).toBe('/');
    }
  });
});

describe('item 4: bodies', () => {
  it('every route that takes a body stops reading at its own limit, chunked or not; a declared length over it is refused before anything is read', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const cookie = await cookieOf(s);
    const id = await startProject(s.page, h, { text: 'Bodies.', wants: 'plan' });
    const json = { 'content-type': 'application/json', origin: h.url, cookie };
    const routes: [string, Record<string, string>, number][] = [
      ['/api/stripe/webhook', { 'content-type': 'application/json' }, 1 << 20],
      ['/auth/sign-in', { 'content-type': 'application/json', origin: h.url }, 4096],
      ['/auth/sign-up', { 'content-type': 'application/json', origin: h.url }, 4096],
      ['/auth/forgot', { 'content-type': 'application/json', origin: h.url }, 4096],
      ['/auth/resend', { 'content-type': 'application/json', origin: h.url }, 4096],
      ['/auth/reset', { 'content-type': 'application/json', origin: h.url }, 4096],
      ['/api/payments/checkout', json, 1024],
      [`/api/projects/${id}/send`, json, 40 * 1024],
      [`/api/projects/${id}/references`, { origin: h.url, cookie }, 10_000_000],
      ['/api/projects', { 'content-type': 'multipart/form-data; boundary=x', origin: h.url, cookie }, 10_000_000 * 3 + 100_000],
    ];
    for (const [u, headers, limit] of routes) {
      const c = await chunked(`${h.url}${u}`, headers, limit + 8 * (1 << 20));
      expect(c.status, u).toBe(413);
      expect(c.writtenBeforeAnswer, u).toBeLessThan(limit + 6 * (1 << 20));
      const t0 = Date.now();
      const d = await new Promise<number>((resolve) => {
        const r = http.request(`${h.url}${u}`, { method: 'POST', headers: { ...headers, 'content-length': String(limit + 1) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        r.on('error', () => resolve(-1));
        r.write('x'); // one byte of the declared length: the answer comes without the rest
      });
      expect(d, u).toBe(413);
      expect(Date.now() - t0, u).toBeLessThan(5000);
    }
  }, 180_000);

  it('a route that needs a session or our own page refuses before reading a byte of the body', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'Gate.', wants: 'plan' });
    const noSession = await chunked(`${h.url}/api/projects/${id}/send`, { 'content-type': 'application/json', origin: h.url }, 64 << 20);
    expect(noSession.status).toBe(401);
    expect(noSession.writtenBeforeAnswer).toBeLessThan(8 << 20);
    const otherSite = await chunked(`${h.url}/api/projects/${id}/references`, { origin: 'http://evil.example', cookie: await cookieOf(s) }, 64 << 20);
    expect(otherSite.status).toBe(403);
    expect(otherSite.writtenBeforeAnswer).toBeLessThan(8 << 20);
  });
});

describe('item 5: nothing internal reaches a creator', () => {
  it('a picture ffmpeg cannot read: a plain message; the command line goes to the team (alerts row web_detail_withheld)', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'A broken picture.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const bad = Buffer.from(pngBytes(16));
    const idat = bad.indexOf('IDAT');
    const len = bad.readUInt32BE(idat - 4);
    for (let i = idat + 4; i < idat + 4 + len; i++) bad[i] ^= 0x5a;
    bad.writeUInt32BE((await import('node:zlib')).crc32(bad.subarray(idat, idat + 4 + len)) >>> 0, idat + 4 + len);
    const r = await s.page.evaluate(async ([u, b64]) => {
      const x = await fetch(u, { method: 'POST', body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
      return { status: x.status, body: await x.text() };
    }, [`/api/projects/${id}/references`, bad.toString('base64')] as const);
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).error).toBe('That picture could not be read. Nothing was stored. Please send another PNG, JPEG, GIF or WebP picture.');
    await expect.poll(async () => (await alertsOfKind('web_detail_withheld')).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const told = await alertsOfKind('web_detail_withheld');
    expect(told.some((d) => /ffmpeg|could not be decoded/.test(String(d.detail)))).toBe(true);
    // The new-project form with the same picture: the same plain words inside its message.
    const f = await s.page.evaluate(async (b64) => {
      const fd = new FormData();
      fd.set('description', 'With a broken picture.');
      fd.set('wants', 'plan');
      fd.append('pictures', new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'x.png', { type: 'image/png' }));
      const x = await fetch('/api/projects', { method: 'POST', body: fd });
      return { status: x.status, body: await x.text() };
    }, bad.toString('base64'));
    expect(f.status).toBe(201);
    expect(f.body).toContain('That picture could not be read.');
    expect(f.body).not.toMatch(/\/tmp|vf-ref-|ffmpeg|max_pixels|\/home\//);
  });

  it('a fault on our side: "Something went wrong" only; the error goes to the team (web_server_error), with no secret', async () => {
    const s = await h.signedIn();
    const st = h.stripe as unknown as { handle: (req: any, res: any) => Promise<void> };
    const orig = st.handle.bind(h.stripe);
    st.handle = async (req, res) => { if (req.method === 'POST' && req.url === '/v1/customers') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"not-a-customer","object":"customer"}'); return; } return orig(req, res); };
    try {
      const r = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } });
      expect(r.status).toBe(500);
      expect(r.json).toEqual({ error: 'Something went wrong on our side. Please try again.' });
    } finally {
      st.handle = orig;
    }
    // The alert row is written after the answer (it never delays it).
    await expect.poll(async () => (await alertsOfKind('web_server_error')).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const told = await alertsOfKind('web_server_error');
    const all = JSON.stringify(told);
    for (const secret of [h.env.SCREENING_SECRET, h.env.MEDIA_LINK_SECRET, h.env.STRIPE_SECRET_KEY, new URL(h.env.DATABASE_URL).password]) expect(all).not.toContain(secret);
  });

  it('plainForCreator lets plain words through and nothing that could be a path, a command line or a stack', () => {
    for (const ok of ['Marks are made on a video, and this project has none yet', 'That version was never made into a video.']) expect(plainForCreator(ok), ok).toBe(true);
    for (const bad of ['ffmpeg -v error -i /tmp/vf-ref-1/in.png', 'not found: /home/x/y', 'Error: boom\n    at f (a.ts:1:1)', 'REFERENCE_MAX_COUNT is not set', 'see in.png', 'the -max_pixels option', 'a "quoted" thing']) {
      expect(plainForCreator(bad), bad).toBe(false);
    }
  });
});

describe('item 2: paying', () => {
  it('an overdue plan: Subscribe takes the creator to Stripe\'s portal (409 with its address), in the browser too', async () => {
    const s = await h.signedIn();
    const first = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } });
    const sessionId = String(first.json.url).match(/cs_test_[0-9a-f]+/)![0];
    const session = h.stripe.sessions.get(sessionId)!;
    const start = Math.floor(Date.now() / 1000) - 40 * 86400;
    h.stripe.addSubscription({ customer: session.customer, priceId: PLAN_PRICE, status: 'past_due', periodStart: start, periodEnd: start + 30 * 86400 });
    const r = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } });
    expect(r.status).toBe(409);
    expect(r.json.portalUrl).toMatch(/^https:\/\/billing\.stripe\.com\//);
    const opened: string[] = [];
    await s.context.route(/^https:\/\/(checkout|billing)\.stripe\.com\/.*/, (route) => { opened.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Stripe stand-in page</h1>' }); });
    await s.page.goto('/credits');
    await s.page.getByRole('button', { name: /Subscribe to the plan/ }).click();
    await expect.poll(() => opened.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(opened[0]).toMatch(/^https:\/\/billing\.stripe\.com\//);
  });

  it('too many payment pages: 429 with Retry-After and a plain message (CHECKOUT_LIMIT, 4 here)', async () => {
    const s = await h.signedIn();
    const statuses: number[] = [];
    let last: Awaited<ReturnType<typeof pageFetch>> | null = null;
    for (let i = 0; i < 5; i++) { last = await pageFetch(s.page, '/api/payments/checkout', { json: { kind: 'plan' } }); statuses.push(last.status); }
    expect(statuses).toEqual([200, 200, 200, 200, 429]);
    expect(last!.json.error).toMatch(/many times/);
    const raw = await fetch(`${h.url}/api/payments/checkout`, { method: 'POST', headers: { origin: h.url, 'content-type': 'application/json', cookie: await cookieOf(s) }, body: '{"kind":"plan"}' });
    expect(raw.status).toBe(429);
    expect(Number(raw.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('item 6: polling', () => {
  it('one creator hammering (300 requests at a time): they get 429 with Retry-After; another creator polling at the page\'s pace gets every answer, quickly', async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    await h.give(a.creatorId, 2000);
    await h.give(b.creatorId, 2000);
    const pa = await startProject(a.page, h, { text: 'Hammer.', wants: 'plan' });
    const pb = await startProject(b.page, h, { text: 'Victim.', wants: 'plan' });
    await waitStatus(h, pa, ['awaiting_input']);
    await waitStatus(h, pb, ['awaiting_input']);
    const ca = await cookieOf(a);
    const cb = await cookieOf(b);
    let stop = false;
    const seen = new Map<number, number>();
    let retryAfter = 0;
    const loops = Array.from({ length: 300 }, async () => {
      while (!stop) {
        try {
          const r = await fetch(`${h.url}/api/projects/${pa}`, { headers: { cookie: ca } });
          await r.arrayBuffer();
          seen.set(r.status, (seen.get(r.status) ?? 0) + 1);
          if (r.status === 429) retryAfter = Number(r.headers.get('retry-after'));
        } catch { /* refused */ }
      }
    });
    await sleep(1500);
    const times: number[] = [];
    const statuses: number[] = [];
    for (let i = 0; i < 16; i++) {
      const t0 = performance.now();
      const r = await fetch(`${h.url}/api/projects/${pb}`, { headers: { cookie: cb } });
      await r.arrayBuffer();
      times.push(performance.now() - t0);
      statuses.push(r.status);
      await sleep(400);
    }
    stop = true;
    await Promise.all(loops);
    times.sort((x, y) => x - y);
    console.log('fix-poll', JSON.stringify({ hammer: Object.fromEntries(seen), victimP50: Math.round(times[8]), victimMax: Math.round(times[15]) }));
    expect(statuses.every((x) => x === 200)).toBe(true);
    expect(times[8]).toBeLessThan(500);
    expect(seen.get(429) ?? 0).toBeGreaterThan(0);
    expect(retryAfter).toBeGreaterThan(0);
  }, 120_000);

  it('with `since`, an unchanged project answers {unchanged: true} from one query; a change gives the whole view again', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'ASK: stamps.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    await sleep(500);
    const full = await pageFetch(s.page, `/api/projects/${id}`);
    expect(full.json.stamp).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const same = await pageFetch(s.page, `/api/projects/${id}?since=${full.json.stamp}`);
    expect(same.json).toEqual({ unchanged: true, stamp: full.json.stamp });
    expect((await pageFetch(s.page, `/api/projects/${id}?since=nope`)).json.conversation).toBeTruthy();
    // The creator answers: the stamp moves and the whole view comes back.
    await pageFetch(s.page, `/api/projects/${id}/send`, { json: { kind: 'answer', text: 'Blue.', wants: 'plan' } });
    await waitStatus(h, id, ['awaiting_input']);
    const after = await pageFetch(s.page, `/api/projects/${id}?since=${full.json.stamp}`);
    expect(after.json.unchanged).toBeUndefined();
    expect(after.json.stamp).not.toBe(full.json.stamp);
    expect(after.json.conversation.length).toBeGreaterThan(full.json.conversation.length);
    // Another creator's project: not found, stamp or not.
    const o = await h.signedIn();
    expect((await pageFetch(o.page, `/api/projects/${id}?since=${after.json.stamp}`)).status).toBe(404);
  });

  it('measured: database transactions per poll (worker stopped; the counts are the server\'s own)', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 10);
    const { createProject } = await import('../lib/projects');
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) ids.push((await createProject(h.db.pool, { creatorId: s.creatorId, title: `many ${i}` })).projectId);
    const cookie = await cookieOf(s);
    // Nothing else may ask the server meanwhile: the pages left open by the tests above poll every few seconds.
    for (const c of h.browser.contexts()) await c.close();
    await h.stopWorker();
    try {
      // A server process reports its counts some seconds after it goes idle (at most PGSTAT_IDLE_INTERVAL, 10 s), so
      // each count is read after a quiet 11 s: what is counted between two reads is what the polls in between did.
      const commits = async () => { await sleep(11_000); return Number((await h.db.pool.query(`select sum(xact_commit)::bigint as n from pg_stat_database where datname = current_database()`)).rows[0].n); };
      await fetch(`${h.url}/api/me`, { headers: { cookie } }); // the creator id is known to the server from here on
      let mark = await commits();
      const measure = async (u: string, n: number) => {
        const t0 = performance.now();
        let last: any = null;
        for (let i = 0; i < n; i++) last = await (await fetch(`${h.url}${u}`, { headers: { cookie } })).json();
        const ms = (performance.now() - t0) / n;
        const now = await commits();
        // the reading itself is one transaction of the test's own pool
        const perPoll = (now - mark - 1) / n;
        mark = now;
        return { perPoll, ms: Math.round(ms), last };
      };
      const list = await measure('/api/projects', 5);
      const fullView = await measure(`/api/projects/${ids[0]}`, 5);
      const unchanged = await measure(`/api/projects/${ids[0]}?since=${fullView.last.stamp}`, 5);
      const credits = await measure('/api/credits', 2);
      const creditsSame = await measure(`/api/credits?since=${credits.last.stamp}`, 5);
      console.log('fix-poll-cost', JSON.stringify({ list: { perPoll: list.perPoll, ms: list.ms }, fullView: { perPoll: fullView.perPoll, ms: fullView.ms }, unchanged: { perPoll: unchanged.perPoll, ms: unchanged.ms }, credits: { perPoll: credits.perPoll, ms: credits.ms }, creditsUnchanged: { perPoll: creditsSame.perPoll, ms: creditsSame.ms } }));
      expect(list.last.projects.length).toBe(200);
      expect(list.perPoll).toBeLessThanOrEqual(1.5);
      expect(unchanged.last).toEqual({ unchanged: true, stamp: fullView.last.stamp });
      expect(unchanged.perPoll).toBeLessThanOrEqual(1.5);
      expect(creditsSame.last.unchanged).toBe(true);
      expect(creditsSame.perPoll).toBeLessThanOrEqual(1.5);
    } finally {
      await h.startWorker();
    }
  }, 300_000);
});

describe('item 9: mutation survivors of the Verifier\'s runs', () => {
  it('an answer that would hold a secret value of the server is withheld (500): any of the secrets, and the database password on its own', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    for (const secret of [h.env.MEDIA_LINK_SECRET, new URL(h.env.DATABASE_URL).password]) {
      // A creator can put any text in a title: here, a value only the server holds.
      const { createProject } = await import('../lib/projects');
      const { projectId } = await createProject(h.db.pool, { creatorId: s.creatorId, title: `title ${secret}` });
      const r = await pageFetch(s.page, '/api/projects');
      expect(r.status).toBe(500);
      expect(r.text).not.toContain(secret);
      expect(r.json).toEqual({ error: 'Something went wrong on our side.' });
      await h.db.pool.query(`update public.projects set title = 'renamed' where id = $1`, [projectId]);
      const again = await pageFetch(s.page, '/api/projects');
      expect(again.status).toBe(200);
    }
  });

  it('the references, stop and sign-out routes refuse another site (403) and change nothing', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'Origins.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const cookie = await cookieOf(s);
    const refs = async () => (await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'reference'`, [id])).rows[0].n;
    const before = await refs();
    for (const origin of ['http://evil.example', `${h.url}.evil.example`]) {
      const r = await fetch(`${h.url}/api/projects/${id}/references`, { method: 'POST', headers: { origin, cookie, 'content-type': 'image/png' }, body: new Uint8Array(pngBytes(16)) });
      expect(r.status).toBe(403);
      // A same-site page of another origin: Sec-Fetch-Site says so.
      const r2 = await fetch(`${h.url}/api/projects/${id}/references`, { method: 'POST', headers: { origin: h.url, 'sec-fetch-site': 'same-site', cookie, 'content-type': 'image/png' }, body: new Uint8Array(pngBytes(16)) });
      expect(r2.status).toBe(403);
    }
    expect(await refs()).toBe(before);
    // Stop: refused from another site (403) where our own page is told there is nothing to stop (409).
    expect((await fetch(`${h.url}/api/projects/${id}/stop`, { method: 'POST', headers: { origin: 'http://evil.example', cookie } })).status).toBe(403);
    expect((await pageFetch(s.page, `/api/projects/${id}/stop`, { json: {} })).status).toBe(409);
    // Sign-out: a forged one leaves the session working.
    const so = await fetch(`${h.url}/auth/signout`, { method: 'POST', headers: { origin: 'http://evil.example', cookie }, redirect: 'manual' });
    expect(so.status).toBe(403);
    expect((await pageFetch(s.page, '/api/me')).status).toBe(200);
  });

  it('a message screening refuses is answered as refused (409), never as sent; the page shows the refusal', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'ASK: a calm film.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const r = await pageFetch(s.page, `/api/projects/${id}/send`, { json: { kind: 'answer', text: 'Something HARMFUL.', wants: 'plan' } });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ ok: false, outcome: 'refused' });
    expect(r.json.message).toMatch(/^Not sent to the agent: /);
    expect(r.json.message).not.toMatch(/Sent\. The agent is on it/);
    expect((await h.db.pool.query(`select status from public.projects where id = $1`, [id])).rows[0].status).toBe('awaiting_input');
    await s.page.goto(`/projects/${id}`);
    await s.page.locator('textarea[name=text]').fill('Another HARMFUL thing.');
    await s.page.getByRole('button', { name: /^Send/ }).first().click();
    await expect.poll(async () => (await s.page.locator('[role=alert], .error').allTextContents()).join(' '), { timeout: 15_000 }).toMatch(/Not sent to the agent/);
    expect(await s.page.locator('.notice').allTextContents()).not.toContain('Sent. The agent is on it.');
  });
});
