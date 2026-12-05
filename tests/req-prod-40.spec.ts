// REQ-PROD-40 (docs/RTM.md): creator B requesting creator A's channel/video/plan by ID is refused; a client-supplied
// owner ID is ignored. (Channels are not built: projects, their videos, references and the plan are what the app has.)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageFetch, pngBytes, startProject, startWebApp, waitStatus, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod40'); }, 600_000);
afterAll(async () => { await h?.close(); });

describe('REQ-PROD-40: a creator reaches only their own data', () => {
  it("B cannot read, change, stop, add to or play A's project, and the ids B sends are ignored", async () => {
    const a = await h.signedIn();
    const b = await h.signedIn();
    await h.give(a.creatorId, 1000);
    await h.give(b.creatorId, 1000);
    const pa = await startProject(a.page, h, { text: 'A film about tides.', wants: 'video', pictures: [pngBytes()] });
    await waitStatus(h, pa, ['awaiting_input']);
    const va = await pageFetch(a.page, `/api/projects/${pa}`);
    expect(va.status).toBe(200);
    expect(va.json.video.url).toMatch(/^\/api\/media\/file\?t=/);
    expect(va.json.references).toHaveLength(1);

    // A's own link works for A.
    expect((await pageFetch(a.page, va.json.video.url)).status).toBe(200);

    // B, by A's project id: nothing.
    expect((await pageFetch(b.page, `/api/projects/${pa}`)).status).toBe(404);
    expect((await pageFetch(b.page, `/api/projects/${pa}/send`, { json: { kind: 'notes', text: 'make it blue', wants: 'video' } })).status).toBe(404);
    expect((await pageFetch(b.page, `/api/projects/${pa}/stop`, { json: {} })).status).toBe(404);
    const png = pngBytes().toString('base64');
    const addRef = await b.page.evaluate(async ([u, b64]) => (await fetch(u, { method: 'POST', body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) })).status, [`/api/projects/${pa}/references`, png] as const);
    expect(addRef).toBe(404);
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'reference'`, [pa])).rows[0].n).toBe(1);
    const page404 = await b.page.goto(`/projects/${pa}`);
    expect(page404!.status()).toBe(404);
    // B gets no link to A's video or pictures: every route that signs one checks the project is the creator's (above), so
    // none was signed, or counted, for B. (A link once signed is a bearer link until it expires, as Supabase Storage's
    // signed links are: lib/projects' videoLink signs only for the owner; docs/handover/projects-web-wiring.md.)
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_media_links where creator_id = $1`, [b.creatorId])).rows[0].n).toBe(0);
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_media_links where creator_id = $1 and project_id = $2`, [a.creatorId, pa])).rows[0].n).toBeGreaterThanOrEqual(1);
    expect(va.json.references[0].url).toBeUndefined(); // no picture is shown, so no link is signed for one
    // B's list holds none of A's projects.
    const list = await pageFetch(b.page, '/api/projects');
    expect(list.json.projects.map((p: { id: string }) => p.id)).not.toContain(pa);
    // Nothing changed on A's project.
    const inputs = await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [pa]);
    expect(inputs.rows[0].n).toBe(1);

    // An owner id sent by the browser is ignored: B's new project is B's.
    const made = await b.page.evaluate(async (other) => {
      const f = new FormData();
      f.set('description', 'Whose is this?');
      f.set('wants', 'plan');
      f.set('creatorId', other);
      f.set('creator_id', other);
      const r = await fetch('/api/projects?creatorId=' + other, { method: 'POST', body: f });
      return r.json();
    }, a.creatorId);
    const owner = await h.db.pool.query(`select creator_id from public.projects where id = $1`, [made.projectId]);
    expect(owner.rows[0].creator_id).toBe(b.creatorId);
    const sent = await pageFetch(b.page, `/api/projects/${made.projectId}/send`, { json: { kind: 'resume', creatorId: a.creatorId, projectId: pa } });
    expect(sent.status).toBe(409); // a resume is not allowed now; and nothing about A was touched
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_inputs where project_id = $1`, [pa])).rows[0].n).toBe(1);

    // The plan: a checkout opened by B with A's id in the body is B's.
    const co = await pageFetch(b.page, '/api/payments/checkout', { json: { kind: 'plan', creatorId: a.creatorId } });
    expect(co.status).toBe(200);
    const recorded = await h.db.pool.query(`select creator_id from public.payments_checkouts order by created_at desc limit 1`);
    expect(recorded.rows[0].creator_id).toBe(b.creatorId);
    // B's credits page shows B's figures only (no plan, B's balance).
    const cb = await pageFetch(b.page, '/api/credits');
    expect(cb.json.plan.active).toBe(false);
    expect(cb.json.spending.map((s: { id: string }) => s.id)).not.toContain(pa);
  });
});
