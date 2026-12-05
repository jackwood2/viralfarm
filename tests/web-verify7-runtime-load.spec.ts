// Verifier, 2026-12-05 (docs/verification/web-and-fixes-2026-12-05.md): the web app's runtime under one creator who
// hammers the polling routes, two tabs sending at once, and a creator whose cookies are deleted mid-turn.
// The built app (web/.next, not rebuilt here), local Postgres, the auth and Stripe stand-ins, the dry worker.
// "FAULT (severity) ..." fails now; "RISK ..." passes and states what was measured.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserContext } from 'playwright-core';
import { pageFetch, startProject, startWebApp, until, waitStatus, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('v7load'); }, 600_000);
afterAll(async () => { await h?.close(); });

async function cookieHeader(c: BrowserContext): Promise<string> {
  return (await c.cookies()).map((k) => `${k.name}=${k.value}`).join('; ');
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

describe('the web app under load and concurrency (Verifier, verify7)', () => {
  it('FAULT (low): one creator hammering the polling route slows every other creator in proportion (600 requests at once: the page data of another creator, 15 ms -> about 3 s): no limit per creator, one pool of 8, no wait limit', async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    await h.give(a.creatorId, 2000);
    await h.give(b.creatorId, 2000);
    const pa = await startProject(a.page, h, { text: 'A film for the hammer.', wants: 'video' });
    const pb = await startProject(b.page, h, { text: 'A film for the victim.', wants: 'video' });
    await waitStatus(h, pa, ['awaiting_input']);
    await waitStatus(h, pb, ['awaiting_input']);
    const ca = await cookieHeader(a.context);
    const cb = await cookieHeader(b.context);

    const timed = async (url: string, cookie: string) => { const t0 = performance.now(); const r = await fetch(url, { headers: { cookie } }); await r.arrayBuffer(); return { ms: performance.now() - t0, status: r.status }; };
    const base: number[] = [];
    for (let i = 0; i < 15; i++) base.push((await timed(`${h.url}/api/projects/${pb}`, cb)).ms);

    // Creator A: 600 loops at once on their own project's page data (what an open page asks every 3 s), for 15 s.
    let stop = false;
    let hammered = 0;
    const statusesA = new Map<number, number>();
    const loops = Array.from({ length: 600 }, async () => {
      while (!stop) {
        try { const r = await timed(`${h.url}/api/projects/${pa}`, ca); hammered++; statusesA.set(r.status, (statusesA.get(r.status) ?? 0) + 1); } catch { /* refused */ }
      }
    });
    await new Promise((r) => setTimeout(r, 2000));
    const under: number[] = [];
    const statusesB: number[] = [];
    let maxConn = 0;
    const end = Date.now() + 13_000;
    while (Date.now() < end) {
      const r = await timed(`${h.url}/api/projects/${pb}`, cb);
      under.push(r.ms);
      statusesB.push(r.status);
      const c = await h.db.pool.query(`select count(*)::int as n from pg_stat_activity where usename = $1`, [h.appRole]);
      maxConn = Math.max(maxConn, c.rows[0].n);
    }
    stop = true;
    await Promise.all(loops);
    const report = {
      baseP50: Math.round(pct(base, 50)), baseMax: Math.round(Math.max(...base)),
      underP50: Math.round(pct(under, 50)), underMax: Math.round(Math.max(...under)), victimRequests: under.length,
      hammerRequests: hammered, hammerStatuses: Object.fromEntries(statusesA), victimNon200: statusesB.filter((s) => s !== 200).length, maxAppConnections: maxConn,
    };
    console.log('load', JSON.stringify(report));
    // The database itself is protected: the app's connections stay within its pool (8, the worker's 16 apart).
    expect(maxConn).toBeLessThanOrEqual(8 + 16);
    // Another creator's page must stay usable: an answer within 2 s while one creator hammers.
    expect(report.underP50, JSON.stringify(report)).toBeLessThan(2000);
  }, 120_000);

  it('RISK: two tabs sending at once to one project: one is queued, the other refused, and both are screened and charged', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'ASK: two tabs.', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    const tab2 = await s.context.newPage();
    await tab2.goto(`/projects/${id}`);
    await s.page.goto(`/projects/${id}`);
    const screenCharges = async () => (await h.db.pool.query(`select count(*)::int as n from public.credit_entries where creator_id = $1 and kind = 'screening'`, [s.creatorId])).rows[0].n;
    const before = await screenCharges();
    const [r1, r2] = await Promise.all([
      pageFetch(s.page, `/api/projects/${id}/send`, { json: { kind: 'answer', text: 'Calm, tab one.', wants: 'plan' } }),
      pageFetch(tab2, `/api/projects/${id}/send`, { json: { kind: 'answer', text: 'Wild, tab two.', wants: 'video' } }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    console.log('two tabs', statuses, r1.text.slice(0, 200), r2.text.slice(0, 200));
    expect(statuses).toEqual([200, 409]);
    await waitStatus(h, id, ['awaiting_input']);
    const turns = await h.db.pool.query(`select count(*)::int as n from public.project_turns where project_id = $1`, [id]);
    expect(turns.rows[0].n).toBe(2); // the idea's turn and one more: the second message started no turn
    const inputs = await h.db.pool.query(`select kind, screening from public.project_inputs where project_id = $1 order by created_at`, [id]);
    console.log('inputs', JSON.stringify(inputs.rows));
    // Both messages were screened, and each screening was charged (REQ-PROD-58: the screening of each thing sent).
    expect((await screenCharges()) - before).toBe(2);
    // What the refused tab is told:
    const refused = r1.status === 409 ? r1 : r2;
    expect(refused.json.error).toBeTruthy();
  }, 120_000);

  it('RISK: a creator whose cookies are deleted mid-turn: the turn goes on and is kept; the open page goes to sign-in at its next poll', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 2000);
    const id = await startProject(s.page, h, { text: 'A film while the cookies go.', wants: 'video' });
    await s.page.goto(`/projects/${id}`);
    await s.context.clearCookies();
    await s.page.waitForURL(/\/sign-in/, { timeout: 15_000 });
    await waitStatus(h, id, ['awaiting_input'], 60_000);
    const v = await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id]);
    expect(v.rows[0].n).toBe(1);
    // Signed in again, the creator finds the video.
    const page = await s.context.newPage();
    await page.goto('/sign-in');
    await page.getByLabel('Email', { exact: true }).fill(s.email);
    await page.getByLabel('Password', { exact: true }).fill(s.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);
    const view = await pageFetch(page, `/api/projects/${id}`);
    expect(view.json.video).toBeTruthy();
    await until(async () => true, 1);
  }, 120_000);

  it('RISK: the list of projects and the credits page grow with the number of projects on every poll (5 s): 200 projects, about 970 transactions and 0.56 s for the list', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 10);
    const { createProject } = await import('../lib/projects');
    for (let i = 0; i < 200; i++) await createProject(h.db.pool, { creatorId: s.creatorId, title: `many ${i}` });
    const cookie = await cookieHeader(s.context);
    const time = async (u: string) => { const t0 = performance.now(); const r = await fetch(`${h.url}${u}`, { headers: { cookie } }); await r.arrayBuffer(); return { status: r.status, ms: Math.round(performance.now() - t0) }; };
    const statements = async () => Number((await h.db.pool.query(`select coalesce(sum(xact_commit), 0)::bigint as n from pg_stat_database where datname = current_database()`)).rows[0].n);
    const c0 = await statements();
    const list = await time('/api/projects');
    const c1 = await statements();
    const credits = await time('/api/credits');
    const c2 = await statements();
    console.log('many-projects', JSON.stringify({ list, listTransactions: c1 - c0, credits, creditsTransactions: c2 - c1 }));
    expect(list.status).toBe(200);
    expect(credits.status).toBe(200);
  }, 300_000);
});
