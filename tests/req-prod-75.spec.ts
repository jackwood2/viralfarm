// REQ-PROD-75 (docs/RTM.md): the latest video plays and downloads for its owner; the link fails after its time and for
// another creator; an earlier version offers to be made again.
// The link is the web app's own signed link (web/server/media-link.ts: the seam until lib/projects signs its own),
// valid MEDIA_LINK_SECONDS (10 s here).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { pageFetch, startProject, startWebApp, waitStatus, type WebApp } from './helpers/web-app';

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
    expect((await pageFetch(other.page, link)).status).toBe(403);
    expect((await fetch(`${h.url}${link}`, { redirect: 'manual' })).status).toBe(401); // no session at all
    const tampered = link.replace(/s=[^&]+/, 's=' + 'A'.repeat(43));
    expect((await pageFetch(s.page, tampered)).status).toBe(403);
    await new Promise((r) => setTimeout(r, 11_500));
    const late = await pageFetch(s.page, link);
    expect(late.status).toBe(410);
    expect(late.json.error).toContain('expired');

    // A second video: the first version is listed as earlier, with the offer to make it again.
    await s.page.goto(`/projects/${id}`);
    await s.page.getByLabel('Ask for a change').fill('Again, but warmer.');
    await s.page.getByLabel('The video').check();
    await s.page.getByRole('button', { name: 'Send', exact: true }).click();
    await waitStatus(h, id, ['running', 'queued', 'awaiting_input']);
    await waitStatus(h, id, ['awaiting_input']);
    const versions = await h.db.pool.query(`select version from public.project_code_versions where project_id = $1 order by version`, [id]);
    expect(versions.rows.length).toBeGreaterThanOrEqual(2);
    const offers = s.page.getByRole('button', { name: 'Make this version again (costs a render)' });
    await expect.poll(() => offers.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    const firstLabel = await s.page.locator('[data-testid=versions] li').first().textContent();
    const n = Number(/Version (\d+)/.exec(firstLabel!)![1]);
    await offers.first().click();
    await expect.poll(async () => (await h.db.pool.query(`select payload->>'text' as t from public.project_inputs where project_id = $1 order by created_at desc limit 1`, [id])).rows[0].t, { timeout: 10_000 })
      .toContain(`version ${n} of its code`);
    // Only the latest video file is kept (REQ-PROD-69).
    expect((await h.db.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0].n).toBe(1);
  });
});
