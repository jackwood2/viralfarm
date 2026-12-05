// Verifier (docs/verification/web-and-fixes-2026-12-05.md, fork W1): what the pages show and send. Hostile strings
// written where a creator or the agent can write (the project's title and messages, the agent's question, plan, summary,
// a fault's message, a refusal's reason, the error page's query) are rendered in Chrome and the DOM is checked; response
// headers and caching; source maps and paths outside the app; what a server fault (the database refusing) shows.
// The BUILT app (web/.next, not rebuilt here), local Postgres, the Auth and Stripe stand-ins, the --dry worker.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { pageFetch, startProject, startWebApp, waitStatus, WEB, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('v7w1pages', { noBuild: true }); }, 600_000);
afterAll(async () => { await h?.close(); });

const X = 'window.__xss=(window.__xss||0)+1';
const HOSTILE = [
  `<img src=x onerror="${X}">`, `<script>${X}</script>`, `"><svg onload="${X}">`, `javascript:${X}`,
  `[a link](javascript:${X})`, `![p](x" onerror="${X})`, `</script><script>${X}</script>`, `</pre><img src=x onerror="${X}">`,
  `<iframe srcdoc="<script>parent.__xss=1</script>"></iframe>`, `{{constructor.constructor('${X}')()}}`, '   ‮',
  `<a href="javascript:${X}">click</a>`, `<style>body{display:none}</style>`, `<meta http-equiv="refresh" content="0;url=http://evil.example">`,
].join(' ');

/** Writes past the database's guard triggers (a throwaway test database; the app's own role could not). */
async function asOwner(sql: string, params: unknown[]): Promise<void> {
  const c = await h.db.pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

async function assertClean(page: Page, where: string): Promise<void> {
  const r = await page.evaluate(() => {
    const all = [...document.querySelectorAll('*')];
    return {
      xss: (window as any).__xss ?? 0,
      onAttrs: all.flatMap((e) => [...e.attributes].filter((a) => a.name.toLowerCase().startsWith('on')).map((a) => `${e.tagName}@${a.name}`)),
      jsHrefs: [...document.querySelectorAll('[href],[src],[action],[formaction]')].map((e) => e.getAttribute('href') ?? e.getAttribute('src') ?? e.getAttribute('action') ?? e.getAttribute('formaction') ?? '').filter((v) => /^\s*javascript:/i.test(v)),
      injected: document.querySelectorAll('img[src="x"], svg, iframe, meta[http-equiv], main style, body style').length,
      text: document.body.innerText,
    };
  });
  expect(r.xss, where).toBe(0);
  expect(r.onAttrs, where).toEqual([]);
  expect(r.jsHrefs, where).toEqual([]);
  expect(r.injected, where).toBe(0);
}

describe('W1: hostile text renders as text', () => {
  it('the title, the creator\'s message, the agent\'s question, plan, summary, a fault, a stop and a refusal: no script runs, no element is injected', async () => {
    const s = await h.signedIn();
    let dialogs = 0;
    s.page.on('dialog', (d) => { dialogs++; void d.dismiss(); });
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: `Make a film. ${HOSTILE}`, wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const turn = (await h.db.pool.query(`select id from public.project_turns where project_id = $1 and ended_at is not null order by ended_at desc limit 1`, [id])).rows[0].id;
    await asOwner(`update public.projects set title = $2 where id = $1`, [id, `<img src=x onerror="${X}"><script>${X}</script>`]);

    const variants: [string, string, Record<string, unknown>, string][] = [
      ['question', 'question', { text: HOSTILE }, 'awaiting_input'],
      ['plan', 'intermediate', { title: HOSTILE, markdown: `# Plan\n\n${HOSTILE}\n\n<details open><summary>x</summary>${HOSTILE}</details>` }, 'awaiting_input'],
      ['video summary', 'video', { summary: HOSTILE }, 'awaiting_input'],
      ['fault', 'failed', { message: HOSTILE }, 'failed'],
    ];
    for (const [what, outcome, detail, status] of variants) {
      await asOwner(`update public.project_turns set outcome = $2, outcome_detail = $3::jsonb, ours = case when $2 = 'failed' then false else ours end where id = $1`, [turn, outcome, JSON.stringify(detail)]);
      await asOwner(`update public.projects set status = $2, work_input_id = case when $2 = 'failed' then (select id from public.project_inputs where project_id = $1 limit 1) else work_input_id end where id = $1`, [id, status]);
      await s.page.goto(`/projects/${id}`);
      await s.page.waitForTimeout(3500); // one poll: the client renders the API's data too
      await assertClean(s.page, what);
      expect(await s.page.locator('body').innerText(), what).toContain('onerror=');
    }
    // A refused message, with its reason.
    await asOwner(`update public.project_inputs set screening = 'refused', refusal_reason = $2 where project_id = $1`, [id, HOSTILE]);
    await s.page.goto(`/projects/${id}`);
    await s.page.waitForTimeout(3500);
    await assertClean(s.page, 'refusal');
    // The list and the credits page show the title.
    for (const p of ['/', '/credits']) {
      await s.page.goto(p);
      await s.page.waitForTimeout(5500);
      await assertClean(s.page, p);
    }
    expect(dialogs).toBe(0);
  }, 180_000);

  it('the error page\'s and sign-in page\'s query strings are not markup', async () => {
    const page = await (await h.context()).newPage();
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; void d.dismiss(); });
    const q = encodeURIComponent(HOSTILE);
    for (const u of [`/auth/error?code=${q}&for=${q}`, `/auth/error?code=${encodeURIComponent(`</script><script>${X}</script>`)}`, `/sign-in?next=${q}`, `/sign-in?next=${encodeURIComponent(`/</script><script>${X}</script>`)}`, `/sign-up?next=${q}`]) {
      await page.goto(u);
      await page.waitForTimeout(300);
      await assertClean(page, u);
    }
    // The fragment the error page reads (Supabase may put the error there).
    await page.goto(`/auth/error#error_code=${q}`);
    await page.waitForTimeout(300);
    await assertClean(page, 'fragment');
    expect(dialogs).toBe(0);
  });
});

describe('W1: headers, caching, source maps', () => {
  it('nosniff, no framing and a same-origin referrer on pages, API answers, the media route, redirects and errors', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 500);
    const id = await startProject(s.page, h, { text: 'Headers.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);
    const v = (await pageFetch(s.page, `/api/projects/${id}`)).json;
    const cookie = (await s.context.cookies(h.url)).map((c) => `${c.name}=${c.value}`).join('; ');
    const seen: Record<string, Record<string, string | null>> = {};
    for (const [u, withCookie] of [
      ['/', true], ['/credits', true], [`/projects/${id}`, true], ['/sign-in', false], ['/no-such-page', true],
      ['/api/me', true], [`/api/projects/${id}`, true], ['/api/projects', true], ['/api/credits', true], [v.video.url, true], ['/api/me', false], ['/credits', false],
    ] as [string, boolean][]) {
      const r = await fetch(`${h.url}${u}`, { headers: withCookie ? { cookie } : {}, redirect: 'manual' });
      const k = `${u.slice(0, 40)}${withCookie ? '' : ' (signed out)'}`;
      seen[k] = Object.fromEntries(['x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy', 'cache-control', 'strict-transport-security', 'permissions-policy'].map((n) => [n, r.headers.get(n)]));
      expect(r.headers.get('x-content-type-options'), k).toBe('nosniff');
      expect(r.headers.get('x-frame-options'), k).toBe('DENY');
      expect(r.headers.get('referrer-policy'), k).toBe('same-origin');
      if (withCookie) expect(r.headers.get('cache-control') ?? '', `${k}: a personal answer must not be stored`).toMatch(/no-store|private/);
    }
    console.log(JSON.stringify(seen, null, 1));
  });

  it('RISK: no Content-Security-Policy on any page (nothing limits what a script injected by a future fault could do); no Strict-Transport-Security from the app itself', async () => {
    for (const u of ['/sign-in', '/sign-up', '/auth/error']) {
      const r = await fetch(`${h.url}${u}`);
      expect(r.headers.get('content-security-policy'), u).toBeNull();
      expect(r.headers.get('strict-transport-security'), u).toBeNull();
    }
  });

  it('no source map is built or served; no file outside the app is served', async () => {
    const chunks = path.join(WEB, '.next', 'static', 'chunks');
    const files = fs.readdirSync(chunks, { recursive: true }).map(String).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    expect(fs.readdirSync(path.join(WEB, '.next', 'static'), { recursive: true }).map(String).filter((f) => f.endsWith('.map'))).toEqual([]);
    for (const f of files.slice(0, 10)) {
      const r = await fetch(`${h.url}/_next/static/chunks/${f}.map`);
      expect(r.status, f).toBe(404);
      const js = await (await fetch(`${h.url}/_next/static/chunks/${f}`)).text();
      expect(js, f).not.toMatch(/sourceMappingURL=(?!data:)/);
      expect(js, f).not.toMatch(/\/home\/|\/Users\/|viralfarm\/lib\//);
    }
    const buildId = fs.readFileSync(path.join(WEB, '.next', 'BUILD_ID'), 'utf8').trim();
    for (const u of ['/.env', '/web/.env', '/../.env', '/_next/static/..%2f..%2f..%2f.env', '/_next/static/%2e%2e/%2e%2e/server/app/page.js', '/_next/server/app/page.js', '/.next/BUILD_ID', '/package.json', '/next.config.ts', '/server/config.ts']) {
      const r = await fetch(`${h.url}${u}`, { redirect: 'manual' });
      const t = await r.text();
      expect(t, u).not.toMatch(/DATABASE_URL=|SUPABASE_URL|process\.env|"dependencies"|nextConfig/);
      expect(t, u).not.toContain(buildId);
    }
  });
});

describe('W1: a server fault shows nothing of the server', () => {
  it('with the database refusing the app\'s role, every route answers a plain 500 or a plain error page: no SQL, role, address, path or stack', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 500);
    const id = await startProject(s.page, h, { text: 'Faults.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    await h.stopWorker();
    const cookie = (await s.context.cookies(h.url)).map((c) => `${c.name}=${c.value}`).join('; ');
    await h.db.pool.query(`revoke service_role from ${h.appRole}`);
    await h.db.pool.query(`select pg_terminate_backend(pid) from pg_stat_activity where usename = $1`, [h.appRole]);
    try {
      const texts: string[] = [];
      for (const [m, u, body] of [
        ['GET', '/'], ['GET', '/credits'], ['GET', `/projects/${id}`], ['GET', '/api/me'], ['GET', '/api/projects'], ['GET', `/api/projects/${id}`], ['GET', '/api/credits'],
        ['POST', `/api/projects/${id}/send`, { kind: 'notes', text: 'x', wants: 'video' }], ['POST', `/api/projects/${id}/stop`, {}], ['POST', '/api/payments/checkout', { kind: 'plan' }],
        ['POST', '/auth/sign-in', { email: 'x@example.com', password: 'a-wrong-password' }],
      ] as [string, string, unknown?][]) {
        const r = await fetch(`${h.url}${u}`, { method: m, redirect: 'manual', headers: { cookie, origin: h.url, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const t = await r.text();
        texts.push(`${m} ${u} ${r.status} ${t.slice(0, 300)}`);
        expect(r.status, `${m} ${u}`).toBeGreaterThanOrEqual(300); // pages: the app layout sends ANY failure of requireCreator to sign-in (307)
      }
      const all = texts.join('\n');
      console.log(texts.map((t) => t.slice(0, 160)).join('\n'));
      const db = new URL(h.appDbUrl);
      for (const bad of [/permission denied/i, /service_role/, new RegExp(h.appRole), new RegExp(db.port), /\/home\/|\/tmp\/|node_modules|\.ts:\d+|at \w+ \(/, /select |insert |relation /i, /postgres/i]) {
        expect(all, String(bad)).not.toMatch(bad);
      }
    } finally {
      await h.db.pool.query(`grant service_role to ${h.appRole}`);
      await h.startWorker();
    }
  }, 120_000);
});
