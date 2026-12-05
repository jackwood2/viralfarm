// REQ-PROD-75 (docs/RTM.md): the latest video plays and downloads for its owner; the link fails after its time; another
// creator gets no link; an earlier version offers to be made again, and is (lib/projects' requestRemake: the render tool,
// not a message to the agent).
// The link is lib/projects' videoLink (signed after the ownership check, counted per creator), valid MEDIA_LINK_SECONDS
// (10 s here). On the local store it is lib/projects' LocalLinkSigner's, served by the app at /api/media/file; on
// Supabase it is Storage's own. Either way it is a bearer link until it expires (REQ-PROD-75's "only for its owner" holds
// when it is signed: docs/verification/day2-2026-12-05.md, section 5).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pageFetch, startProject, startWebApp, waitStatus, type WebApp } from './helpers/web-app';
import { scriptedWorker } from './helpers/web-scripted-worker';
import { fakeMp4 } from './helpers/projects-fakes';
import { PlayableStandInRenderer } from '../tools/studio/tools';
import type { RunTurnInput, RunTurnResult, TurnHooks } from '../lib/projects';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod75', { env: { MEDIA_LINK_SECONDS: '10' } }); }, 600_000);
afterAll(async () => { await h?.close(); });

describe('REQ-PROD-75: the video', () => {
  it('plays in the page and downloads for its owner; the link fails after its time and for another creator; an earlier version can be made again', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 5000);
    const id = await startProject(s.page, h, { text: 'A first cut.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input']);
    await s.page.goto(`/projects/${id}`);

    // It plays: the browser loads the file through the link and knows its length.
    const video = s.page.locator('[data-testid=video] video');
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    expect(await video.evaluate((v: HTMLVideoElement) => v.duration)).toBeGreaterThan(1);
    await video.evaluate((v: HTMLVideoElement) => { v.muted = true; return v.play(); });
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10_000 }).toBeGreaterThan(0);

    // It downloads: the bytes are the kept video's.
    const [download] = await Promise.all([s.page.waitForEvent('download'), s.page.getByRole('link', { name: 'Download the video' }).click()]);
    const file = await download.path();
    const kept = await h.db.pool.query(`select sha256 from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id]);
    expect(createHash('sha256').update(fs.readFileSync(file!)).digest('hex')).toBe(kept.rows[0].sha256);

    // The link: another creator is refused; after its time even the owner is refused.
    const link = (await pageFetch(s.page, `/api/projects/${id}`)).json.video.url as string;
    const ranged = await s.page.evaluate(async (u) => { const r = await fetch(u, { headers: { range: 'bytes=0-99' } }); return { status: r.status, range: r.headers.get('content-range'), len: (await r.arrayBuffer()).byteLength }; }, link);
    expect(ranged.status).toBe(206);
    expect(ranged.len).toBe(100);
    const other = await h.signedIn();
    // another creator gets no link (the project is not found for them) and signs nothing
    expect((await pageFetch(other.page, `/api/projects/${id}`)).status).toBe(404);
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_media_links where creator_id = $1`, [other.creatorId])).rows[0].n).toBe(0);
    expect((await fetch(`${h.url}${link}`, { redirect: 'manual' })).status).toBe(401); // the local route also asks for a session
    const tampered = link.replace(/\.[A-Za-z0-9_-]{43}$/, '.' + 'A'.repeat(43));
    expect(tampered).not.toBe(link);
    expect((await pageFetch(s.page, tampered)).status).toBe(403);
    // every link handed out is counted for its creator, and a page that keeps asking does not sign one per question
    const counted = (await h.db.pool.query(`select count(*)::int as n, min(kind) as kind from public.project_media_links where creator_id = $1 and project_id = $2`, [s.creatorId, id])).rows[0];
    expect(counted.kind).toBe('video');
    expect(counted.n).toBeGreaterThanOrEqual(1);
    expect(counted.n).toBeLessThanOrEqual(6);
    await new Promise((r) => setTimeout(r, 11_500));
    const late = await pageFetch(s.page, link);
    expect(late.status).toBe(410);
    expect(late.json.error).toContain('expired');

    // A second video, from changed code (a scripted turn: the dry model always writes the same film), so the first video's
    // version is an earlier one; the remake is rendered by the worker's render tool (the studio's playable stand-in).
    const firstVersion = (await h.db.pool.query(`select code_version from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0].code_version;
    const w = await scriptedWorker(h, () => ({
      async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
        fs.writeFileSync(path.join(input.workspaceDir, 'film', 'film.js'), '// warmer\nexport default function film(t) { return { t, warm: true }; }\n');
        const mp4 = fakeMp4(`warmer ${input.turnId}`, 512);
        fs.mkdirSync(path.join(input.workspaceDir, 'renders'), { recursive: true });
        fs.writeFileSync(path.join(input.workspaceDir, 'renders', 'final.mp4'), mp4);
        await hooks.onToolOutput({ kind: 'video', path: 'renders/final.mp4', sha256: createHash('sha256').update(mp4).digest('hex'), bytes: mp4.length });
        return { sessionId: input.sessionId ?? `scripted-${input.turnId}`, outcome: { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'Warmer.' }, savePoints: 0 };
      },
    }), { renderer: new PlayableStandInRenderer() });
    try {
      await s.page.goto(`/projects/${id}`);
      await s.page.getByLabel('Ask for a change').fill('Again, but warmer.');
      await s.page.getByLabel('The video').check();
      await s.page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(async () => (await h.db.pool.query(`select code_version from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0]?.code_version, { timeout: 30_000 })
        .toBeGreaterThan(firstVersion);
      await waitStatus(h, id, ['awaiting_input']);

      // The first video's version is listed as earlier, with the offer to make it again; versions never made into a video
      // are listed without it.
      const offers = s.page.getByRole('button', { name: 'Make this version again (costs a render)' });
      await expect.poll(() => offers.count(), { timeout: 15_000 }).toBe(1);
      const offered = s.page.locator('[data-testid=versions] li', { has: offers });
      const n = Number(/Version (\d+)/.exec((await offered.textContent())!)![1]);
      expect(n).toBe(firstVersion);
      const agentTurns = async () => (await h.db.pool.query(`select count(*)::int as n from public.project_turns where project_id = $1 and runner_input_kind <> 'remake'`, [id])).rows[0].n;
      const turnsBefore = await agentTurns();
      await offers.click();
      await expect.poll(async () => (await h.db.pool.query(`select kind, payload, screening from public.project_inputs where project_id = $1 order by created_at desc limit 1`, [id])).rows[0], { timeout: 10_000 })
        .toEqual({ kind: 'remake', payload: { version: n }, screening: 'not_needed' });
      // the latest video is now that version's, made by the render tool; the agent was not asked
      await expect.poll(async () => (await h.db.pool.query(`select code_version from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0]?.code_version, { timeout: 60_000 }).toBe(n);
      await waitStatus(h, id, ['awaiting_input']);
      expect(await agentTurns()).toBe(turnsBefore);
      expect((await h.db.pool.query(`select outcome from public.project_turns where project_id = $1 and runner_input_kind = 'remake'`, [id])).rows).toEqual([{ outcome: 'video' }]);
      await expect.poll(() => s.page.locator('[data-testid=conversation]').textContent(), { timeout: 15_000 }).toContain(`Version ${n} was made again`);
      // and it plays in the page
      await s.page.reload();
      await expect.poll(() => s.page.locator('[data-testid=video] video').evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    } finally {
      await w.close();
    }
    // Only the latest video file is kept (REQ-PROD-69).
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0].n).toBe(1);
  });
});
