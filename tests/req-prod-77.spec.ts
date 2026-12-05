// REQ-PROD-77 (docs/RTM.md): a paused project shows what it needs and resumes when credits arrive; a fault shows the
// message and the return; no response of any route holds a cost, a margin, a key or another creator's data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { refund, projectReport, formatCredits, COST_KINDS } from '../lib/credits';
import { pageFetch, startProject, startWebApp, waitStatus, ROOT, type WebApp } from './helpers/web-app';
import { scriptedWorker } from './helpers/web-scripted-worker';

let h: WebApp;
// A team is named (REQ-PROD-79), so the team's page exists on this server: the creator must still get nothing of it.
beforeAll(async () => { h = await startWebApp('prod77', { env: { TEAM_MEMBERS: 'team-77@example.com' } }); }, 600_000);
afterAll(async () => { await h?.close(); });

let creator: Awaited<ReturnType<WebApp['signedIn']>>;
let other: Awaited<ReturnType<WebApp['signedIn']>>;
let otherProject = '';
const projects: string[] = [];

describe('REQ-PROD-77: what the creator sees, and what they never see', () => {
  it('a project paused for credits says what it needs and goes on by itself when credits arrive', async () => {
    creator = await h.signedIn();
    await h.give(creator.creatorId, 100);
    const id = await startProject(creator.page, h, { text: 'EXPENSIVE: a long epic.', wants: 'video' });
    projects.push(id);
    await waitStatus(h, id, ['paused_no_credits']);
    await creator.page.goto(`/projects/${id}`);
    await creator.page.evaluate(() => { (window as any).__kept = 77; });
    const paused = creator.page.getByTestId('paused');
    expect(await paused.textContent()).toContain('It needs more credits to go on');
    expect(await paused.getByRole('link', { name: 'Add credits' }).getAttribute('href')).toBe('/credits');
    expect(await creator.page.getByTestId('state').textContent()).toBe('Paused: out of credits');

    await h.give(creator.creatorId, 3000); // a purchase arrives (as Stripe's notice would make it)
    await waitStatus(h, id, ['awaiting_input'], 60_000); // the worker's sweep resumed it; the dry model finished the video
    await expect.poll(() => creator.page.getByTestId('video').count(), { timeout: 15_000 }).toBe(1);
    expect(await creator.page.getByTestId('paused').count()).toBe(0);
    expect(await creator.page.evaluate(() => (window as any).__kept)).toBe(77);
    const kinds = await h.db.pool.query(`select kind from public.project_inputs where project_id = $1 order by created_at`, [id]);
    expect(kinds.rows.map((r) => r.kind)).toEqual(['idea', 'resume']);
  });

  it('a fault shows a plain message, what was returned and that the team was told', async () => {
    const w = await scriptedWorker(h, () => ({
      async runTurn(input) {
        return { sessionId: `s-${input.turnId}`, outcome: { kind: 'failed', reason: 'INTERNAL-REASON-77: the renderer host refused', ours: true }, savePoints: 0 };
      },
    }));
    try {
      const id = await startProject(creator.page, h, { text: 'This one will fail on our side.', wants: 'video' });
      projects.push(id);
      await waitStatus(h, id, ['failed']);
      await creator.page.goto(`/projects/${id}`);
      await creator.page.evaluate(() => { (window as any).__kept = 77; });
      const fault = creator.page.getByTestId('fault');
      expect(await fault.textContent()).toContain('Something went wrong on our side. You can try again.');
      expect(await fault.textContent()).toContain('Credits returned to you for this project so far: 0.00');
      expect(await fault.textContent()).toContain('The team has been told.');
      expect(await creator.page.content()).not.toContain('INTERNAL-REASON-77');
      const alert = await h.db.pool.query(`select count(*)::int as n from public.alerts where kind = 'project_turn_failed' and detail->>'projectId' = $1`, [id]);
      expect(alert.rows[0].n).toBe(1);
      // The team gives credits back: the page shows it, without a reload.
      await refund(h.db.pool, { creatorId: creator.creatorId, projectId: id, microCredits: 5_000_000, givenBy: 'team (test)', reason: 'a fault on our side', idempotencyKey: `t77-${randomUUID()}` });
      await expect.poll(() => fault.textContent(), { timeout: 15_000 }).toContain('so far: 5.00');
      expect(await creator.page.evaluate(() => (window as any).__kept)).toBe(77);
      expect(await fault.getByRole('button', { name: 'Try again' }).count()).toBe(1);
    } finally {
      await w.close();
    }
  });

  it('no page, response or error holds a provider cost, a margin, a rate, a key, a storage key, an internal reason or another creator\'s data', async () => {
    other = await h.signedIn();
    await h.give(other.creatorId, 500);
    otherProject = await startProject(other.page, h, { text: 'OTHER-CREATOR-TITLE-77', wants: 'video' });
    await waitStatus(h, otherProject, ['awaiting_input']);

    const bodies: string[] = [];
    const get = async (u: string) => { const r = await pageFetch(creator.page, u); bodies.push(`${r.status} ${r.text}`); return r; };
    await get('/api/me');
    await get('/api/projects');
    await get('/api/credits');
    for (const id of projects) {
      const v = await get(`/api/projects/${id}`);
      if (v.json?.video) bodies.push(`video-head ${(await creator.page.evaluate(async (u) => { const r = await fetch(u, { headers: { range: 'bytes=0-0' } }); return [...r.headers].join(';'); }, v.json.video.url))}`);
    }
    // errors too
    await get(`/api/projects/${otherProject}`);
    await get(`/api/projects/${randomUUID()}`);
    bodies.push(JSON.stringify(await pageFetch(creator.page, `/api/projects/${projects[0]}/send`, { json: { kind: 'notes', text: '', wants: 'video' } })));
    bodies.push((await pageFetch(creator.page, `/api/projects/${otherProject}/stop`, { json: {} })).text);
    bodies.push(JSON.stringify(await pageFetch(creator.page, '/api/payments/checkout', { json: { kind: 'pack', pack: 'nope' } })));
    bodies.push(JSON.stringify(await pageFetch(creator.page, '/api/projects', { json: {} })));
    // The team's page and route (REQ-PROD-79), asked for by a creator: nothing of the team's fields comes back.
    for (const u of ['/team', `/team/creators/${creator.creatorId}`, '/api/team/refund']) bodies.push(`${u} ${JSON.stringify(await pageFetch(creator.page, u))}`);
    const teamTry = await pageFetch(creator.page, '/api/team/refund', { json: { creatorId: creator.creatorId, token: randomUUID(), credits: '100', reason: 'myself' } });
    expect(teamTry.status).toBe(404);
    bodies.push(JSON.stringify(teamTry));
    for (const p of ['/', '/credits', ...projects.map((id) => `/projects/${id}`)]) {
      await creator.page.goto(p);
      bodies.push(`${p} ${await creator.page.content()}`);
    }
    const all = bodies.join('\n');
    const forbidden = [
      'provider_cost', 'providerCost', 'UsdMicros', 'usd_micros', 'costUsd', 'cost_usd', 'margin', 'difference', 'creditsValue',
      'credits_per_usd', 'creditsPerUsd', 'covers', 'storage_key', 'storageKey', 'internal_reason', 'internalReason', 'INTERNAL-REASON-77',
      'lease_token', 'session_id', 'sessionId', 'stripe_customer', 'cus_', 'sub_', 'in_',
      // the team's fields (REQ-PROD-79: the team's code path is apart from the creator's)
      'refund_by', 'refundBy', 'givenBy', 'resolved_by', 'resolvedBy', 'team_actions', 'alert_resolutions', 'actor_', 'vfteam',
      'team-77@example.com', 'TEAM_MEMBERS', 'project_turn_failed',
      h.env.DATABASE_URL, h.env.SCREENING_SECRET, h.env.MEDIA_LINK_SECRET, h.env.STRIPE_SECRET_KEY, h.env.STRIPE_WEBHOOK_SECRET,
      new URL(h.env.DATABASE_URL).password,
      other.creatorId, other.userId, other.email, otherProject, 'OTHER-CREATOR-TITLE-77',
    ];
    // (CSS's own "margin:" in the pages' styles is not a margin of ours.)
    // (and the inline styles of Next's own not-found page, escaped once or twice inside JSON)
    const allButCss = all.replace(/\\*"?margin(-[a-z]+)?\\*"?\s*:/gi, '');
    const hits = forbidden.filter((f) => (f === 'in_' || f === 'sub_' || f === 'cus_' ? new RegExp(`\\b${f}[A-Za-z0-9]{8,}`).test(allButCss) : allButCss.includes(f)));
    const near = hits.map((f) => { const i = allButCss.indexOf(f); return `${f}: ${allButCss.slice(Math.max(0, i - 80), i + 80)}`; });
    expect(near.join("\n----\n")).toBe("");

    // Values, not only names (fix round of 2026-12-05, item 5): the spending table shows each kind's credits as
    // lib/credits counts them, and no answer holds this creator's provider costs or margins in any form a page could
    // print them (millionths of a dollar, dollars to four or six places), nor an internal path or a stack.
    const creditsAnswer = await pageFetch(creator.page, "/api/credits");
    if (!creditsAnswer.json?.spending) throw new Error(`credits answer: ${creditsAnswer.status} ${creditsAnswer.text.slice(0, 300)}`);
    const values: string[] = [];
    for (const id of projects) {
      const r = await projectReport(h.db.pool, id, { creatorId: creator.creatorId });
      const row = creditsAnswer.json.spending.find((x: { id: string }) => x.id === id);
      for (const k of COST_KINDS) {
        expect(row.byKind[k], `${id} ${k}`).toBe(formatCredits(r.byKind[k].microCreditsDeducted, 2));
        for (const v of [r.byKind[k].providerCostUsdMicros, r.byKind[k].differenceUsdMicros, r.byKind[k].creditsValueUsdMicros]) {
          if (Math.abs(v) >= 1000) values.push(String(v), (v / 1e6).toFixed(6), (v / 1e6).toFixed(4));
        }
      }
      expect(row.totalText).toBe(formatCredits(r.total.microCreditsDeducted, 2));
      expect(row.returnedText).toBe(formatCredits(r.refundedMicroCredits, 2));
      for (const v of [r.total.providerCostUsdMicros, r.total.differenceUsdMicros]) if (Math.abs(v) >= 1000) values.push(String(v), (v / 1e6).toFixed(6), (v / 1e6).toFixed(4));
    }
    // The expensive project cost the provider something: there are values to look for.
    expect(values.length).toBeGreaterThan(0);
    const shown = [...new Set(values)].filter((v) => !/^-?0\.0+$/.test(v));
    const paths = [h.storeDir, os.tmpdir() + '/vf-', ROOT.replace(/\/$/, ''), '/home/', 'node_modules', 'file://', '    at '];
    const valueHits = [...shown, ...paths].filter((v) => allButCss.includes(v)).map((v) => { const i = allButCss.indexOf(v); return `${v}: ${allButCss.slice(Math.max(0, i - 80), i + 80)}`; });
    expect(valueHits.join("\n----\n")).toBe("");
  });
});
