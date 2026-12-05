// REQ-TECH-91 (docs/RTM.md): a route ignores a creator id sent by the browser; a forged cross-site request changes
// nothing; no page, script or response holds the service key, a provider's key or the database address.
// Also: the back end's queries from a route do not run as the login role (on Supabase, `postgres`): the app logs in as a
// role that can do nothing itself (NOINHERIT, member of service_role only), so a route that works ran `set role
// service_role` (web/server/db.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { ensureBuilt, pageFetch, startProject, startWebApp, waitStatus, WEB, type WebApp } from './helpers/web-app';

// Values no build or page may ever contain: set in the environment of the BUILD and of the running app and worker.
const MARKERS: Record<string, string> = {
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_MARKER91serviceKeyNeverInAPage',
  SUPABASE_SECRET_KEY: 'sb_secret_MARKER91secretKeyNeverInAPage',
  ANTHROPIC_API_KEY: 'sk-ant-MARKER91anthropicKeyNeverInAPage',
  ELEVENLABS_API_KEY: 'MARKER91elevenLabsKeyNeverInAPage',
  MODAL_TOKEN_SECRET: 'MARKER91modalSecretNeverInAPage',
  SUPABASE_DB_URL: 'postgresql://postgres.MARKER91ref:MARKER91dbPassword@aws-0-marker91.pooler.supabase.com:5432/postgres',
};

// Its own build folder (web/.next-tech91): this file builds with the markers in the environment, and must not replace
// the build another test or process is serving (web/.next).
const DIST = '.next-tech91';

let h: WebApp;
let evil: http.Server;
let evilUrl = '';
beforeAll(async () => {
  ensureBuilt(true, MARKERS, DIST); // a fresh build WITH the secrets in its environment
  h = await startWebApp('tech91', { noBuild: true, env: MARKERS, dist: DIST });
  evil = http.createServer((req, res) => {
    const target = decodeURIComponent((req.url ?? '/').slice(1));
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body>
      <form id="f" method="post" action="${target}"><input name="description" value="forged"><input name="wants" value="video"></form>
      <script>
        window.fetchResult = fetch(${JSON.stringify(target)}, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'notes', text: 'forged', wants: 'video' }) })
          .then((r) => r.status, () => 'blocked');
      </script></body></html>`);
  });
  await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r));
  evilUrl = `http://localhost:${(evil.address() as AddressInfo).port}`;
}, 900_000);
afterAll(async () => { await h?.close(); evil?.close(); });

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

describe('REQ-TECH-91: who is asking, from the session alone; nothing secret leaves the server', () => {
  it('the build (every page, script chunk and server file) holds none of the secrets', () => {
    const files = filesUnder(path.join(WEB, DIST)).filter((f) => !f.includes(`${path.sep}cache${path.sep}`));
    expect(files.some((f) => f.includes(`${path.sep}static${path.sep}chunks${path.sep}`))).toBe(true);
    const secrets = [...Object.values(MARKERS), 'MARKER91'];
    const hits: string[] = [];
    for (const f of files) {
      const text = fs.readFileSync(f).toString('latin1');
      for (const s of secrets) if (text.includes(s)) hits.push(`${path.relative(WEB, f)}: ${s}`);
    }
    expect(hits).toEqual([]);
    // The browser's scripts do not read the server's settings by name either.
    const client = files.filter((f) => f.includes(`${path.sep}static${path.sep}`)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const name of ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL', 'DATABASE_URL', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY', 'MEDIA_LINK_SECRET', 'SCREENING_SECRET']) {
      expect(client, name).not.toContain(name);
    }
  });

  it('no page, response or error of any route holds a secret or the database address', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'A film for the secrets check.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);
    const texts: string[] = [];
    for (const p of ['/', '/credits', `/projects/${id}`, '/sign-in', '/sign-up', '/forgot-password', '/reset-password', '/auth/error', '/no-such-page']) {
      await s.page.goto(p);
      texts.push(await s.page.content());
    }
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/me'], ['GET', '/api/credits'], ['GET', '/api/projects'], ['GET', `/api/projects/${id}`],
      ['POST', `/api/projects/${id}/send`, { kind: 'bogus' }], ['POST', `/api/projects/${id}/stop`, {}],
      ['POST', '/api/payments/checkout', { kind: 'plan' }], ['POST', '/api/payments/portal', {}], ['POST', '/api/projects', {}],
      ['GET', '/api/no-such-route'], ['POST', '/auth/sign-in', { email: 'x@example.com', password: 'wrong-password' }],
      ['POST', '/auth/forgot', { email: 'x@example.com' }], ['POST', '/auth/reset', { password: 'abcdefghij' }],
    ];
    for (const [method, u, json] of routes) {
      const r = await pageFetch(s.page, u, { method, json });
      texts.push(`${r.status} ${r.text}`);
    }
    const video = (await pageFetch(s.page, `/api/projects/${id}`)).json.video;
    texts.push(JSON.stringify(await s.page.evaluate(async (u) => { const r = await fetch(u, { headers: { range: 'bytes=0-10' } }); return [...r.headers]; }, video.url)));
    const wh = await fetch(`${h.url}/api/stripe/webhook`, { method: 'POST', body: '{}' });
    texts.push(`${wh.status} ${await wh.text()} ${[...wh.headers].join(';')}`);
    const all = texts.join('\n');
    const db = new URL(h.env.DATABASE_URL);
    const forbidden = [...Object.values(MARKERS), 'MARKER91', h.env.DATABASE_URL, decodeURIComponent(db.password), `${db.host}${db.pathname}`, h.env.SCREENING_SECRET, h.env.MEDIA_LINK_SECRET, h.env.STRIPE_SECRET_KEY, h.env.STRIPE_WEBHOOK_SECRET];
    expect(forbidden.filter((f) => all.includes(f))).toEqual([]);
    // The browser gets the project's address and the publishable key, and nothing else of Supabase's.
    expect(texts[3]).toContain(h.env.SUPABASE_PUBLISHABLE_KEY); // the sign-in page (the Google button)
  });

  it('a creator id sent by the browser is ignored', async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    await h.give(b.creatorId, 100);
    const r = await b.page.evaluate(async (other) => {
      const f = new FormData();
      f.set('description', 'mine');
      f.set('wants', 'plan');
      f.set('creatorId', other);
      return (await fetch(`/api/projects?creatorId=${other}`, { method: 'POST', body: f, headers: { 'x-creator-id': other } })).json();
    }, a.creatorId);
    expect((await h.db.pool.query(`select creator_id from public.projects where id = $1`, [r.projectId])).rows[0].creator_id).toBe(b.creatorId);
    const me = await pageFetch(b.page, `/api/me?creatorId=${a.creatorId}`);
    expect(me.json.email).toBe(b.email);
  });

  it('a forged cross-site request changes nothing', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 1000);
    const id = await startProject(s.page, h, { text: 'Target of a forgery.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const count = async () => (await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [id])).rows[0].n;
    const projects = async () => (await h.db.pool.query(`select count(*)::int as n from public.projects where creator_id = $1`, [s.creatorId])).rows[0].n;
    const n0 = await count();
    const p0 = await projects();

    // Another site, in the same signed-in browser: a script's fetch and a form's post to our routes.
    const page = await s.context.newPage();
    await page.goto(`${evilUrl}/${encodeURIComponent(`${h.url}/api/projects/${id}/send`)}`);
    const fetchStatus = await page.evaluate(() => (window as any).fetchResult);
    expect(fetchStatus === 'blocked' || fetchStatus === 401 || fetchStatus === 403).toBe(true);
    await page.goto(`${evilUrl}/${encodeURIComponent(`${h.url}/api/projects`)}`);
    const [resp] = await Promise.all([page.waitForNavigation(), page.evaluate(() => (document.getElementById('f') as HTMLFormElement).submit())]);
    expect([401, 403]).toContain(resp!.status());
    await page.goto(`${evilUrl}/${encodeURIComponent(`${h.url}/auth/signout`)}`);
    await Promise.all([page.waitForNavigation(), page.evaluate(() => (document.getElementById('f') as HTMLFormElement).submit())]);

    // Even with the session's cookie in hand, a request without our Origin is refused.
    const cookie = (await s.context.cookies(h.url)).map((c) => `${c.name}=${c.value}`).join('; ');
    for (const origin of [undefined, evilUrl, 'null']) {
      const r = await fetch(`${h.url}/api/projects/${id}/send`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ kind: 'notes', text: 'forged', wants: 'video' }) });
      expect(r.status, String(origin)).toBe(403);
    }
    const r2 = await fetch(`${h.url}/api/projects/${id}/send`, { method: 'POST', headers: { cookie, origin: h.url, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'notes', text: 'forged', wants: 'video' }) });
    expect(r2.status).toBe(403);

    expect(await count()).toBe(n0);
    expect(await projects()).toBe(p0);
    // still signed in: the forged sign-out did nothing
    expect((await pageFetch(s.page, '/api/me')).status).toBe(200);
  });

  it("a route's queries do not run as the login role: they run as service_role, set by the server itself", async () => {
    // The app's login role can read nothing by itself...
    const direct = new pg.Client({ connectionString: h.appDbUrl });
    await direct.connect();
    try {
      const who = await direct.query(`select current_user, session_user`);
      expect(who.rows[0].current_user).toBe(h.appRole);
      await expect(direct.query(`select id from public.projects limit 1`)).rejects.toThrow(/permission denied/);
      await expect(direct.query(`select id from public.creators limit 1`)).rejects.toThrow(/permission denied/);
    } finally {
      await direct.end();
    }
    // ...yet the routes read and write: their connections ran `set role service_role`.
    const s = await h.signedIn();
    expect((await pageFetch(s.page, '/api/projects')).status).toBe(200);
    const sessions = await h.db.pool.query(`select count(*)::int as n from pg_stat_activity where usename = $1`, [h.appRole]);
    expect(sessions.rows[0].n).toBeGreaterThan(0);
  });
});
