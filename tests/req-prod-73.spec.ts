// REQ-PROD-73 (docs/RTM.md): a signed-in creator sees only their projects with each state shown; starting one with a
// description, a reference and "plan first" creates it and sends the input.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pngBytes, startProject, startWebApp, until, waitStatus, type WebApp } from './helpers/web-app';
import { scriptedWorker } from './helpers/web-scripted-worker';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod73'); }, 600_000);
afterAll(async () => { await h?.close(); });

async function listStates(page: import('playwright-core').Page): Promise<Record<string, string>> {
  return page.locator('[data-testid=projects] li').evaluateAll((els) => Object.fromEntries(els.map((e) => [
    e.getAttribute('data-project-id') ?? '', `${e.querySelector('[data-testid=state]')?.textContent ?? ''}${e.querySelector('[data-testid=has-video]') ? ' +video' : ''}`,
  ])));
}

describe('REQ-PROD-73: the list of projects and starting one', () => {
  it('starting a project with a description, a reference picture and "plan first" makes it and sends the idea', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 5000);
    const pic = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vf73-')), 'ref.png');
    fs.writeFileSync(pic, pngBytes(1200)); // 1,440,000 pixels: reduced on arrival to REFERENCE_MAX_PIXELS (1,000,000)
    await s.page.getByLabel('Describe the video').fill('A lighthouse at night, with the reference picture as its colour.');
    await s.page.getByLabel(/Reference pictures/).setInputFiles(pic);
    await s.page.getByLabel('A plan first, to check before the video').check();
    await s.page.getByRole('button', { name: 'Start' }).click();
    await s.page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
    const id = s.page.url().split('/').pop()!;
    const p = await h.db.pool.query(`select creator_id, title from public.projects where id = $1`, [id]);
    expect(p.rows[0].creator_id).toBe(s.creatorId);
    expect(p.rows[0].title).toContain('A lighthouse at night');
    const inputs = await h.db.pool.query(`select kind, wants, payload, screening from public.project_inputs where project_id = $1`, [id]);
    expect(inputs.rows).toHaveLength(1);
    expect(inputs.rows[0]).toMatchObject({ kind: 'idea', wants: 'intermediate', screening: 'allowed' });
    const refs = await h.db.pool.query(`select id, width, height, original_width from public.project_files where project_id = $1 and kind = 'reference'`, [id]);
    expect(refs.rows).toHaveLength(1);
    expect(refs.rows[0].width * refs.rows[0].height).toBeLessThanOrEqual(1_000_000);
    expect(refs.rows[0].original_width).toBe(1200);
    expect(inputs.rows[0].payload.referenceIds).toEqual([refs.rows[0].id]);
    // The plan comes back (the dry model shows a plan when one is wanted first).
    await waitStatus(h, id, ['awaiting_input']);
    await expect.poll(() => s.page.locator('[data-outcome=intermediate]').count(), { timeout: 15_000 }).toBe(1);
  });

  it('more pictures than allowed are refused, and nothing is made', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 100);
    const before = (await h.db.pool.query(`select count(*)::int as n from public.projects where creator_id = $1`, [s.creatorId])).rows[0].n;
    const r = await s.page.evaluate(async (b64) => {
      const f = new FormData();
      f.set('description', 'too many');
      f.set('wants', 'plan');
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      for (let i = 0; i < 4; i++) f.append('pictures', new File([bin], `r${i}.png`, { type: 'image/png' }));
      const res = await fetch('/api/projects', { method: 'POST', body: f });
      return { status: res.status, body: await res.json() };
    }, pngBytes().toString('base64'));
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('At most 3');
    expect((await h.db.pool.query(`select count(*)::int as n from public.projects where creator_id = $1`, [s.creatorId])).rows[0].n).toBe(before);
  });

  it('the list shows only the creator\'s own projects, each with its state: working, waiting, paused for credits, stopped by a fault, has a video', async () => {
    const other = await h.signedIn();
    await h.give(other.creatorId, 1000);
    const others = await startProject(other.page, h, { text: 'Not yours.', wants: 'plan' });

    const s = await h.signedIn();
    await h.give(s.creatorId, 100);
    const withVideo = await startProject(s.page, h, { text: 'A short one.', wants: 'video' });
    await waitStatus(h, withVideo, ['awaiting_input']);
    const waiting = await startProject(s.page, h, { text: 'ASK first.', wants: 'plan' });
    await waitStatus(h, waiting, ['awaiting_input']);
    // EXPENSIVE: the dry model reports 100,000 output tokens: the balance goes below zero and the work pauses.
    const paused = await startProject(s.page, h, { text: 'EXPENSIVE film.', wants: 'video' });
    await waitStatus(h, paused, ['paused_no_credits']);

    // A fault and a project still working, from a scripted worker: the first turn fails on our side, the next one waits.
    const w = await scriptedWorker(h, () => ({
      async runTurn(input) {
        if (input.input.kind === 'idea' && 'text' in input.input && input.input.text.startsWith('FAIL')) {
          return { sessionId: `s-${input.turnId}`, outcome: { kind: 'failed', reason: 'scripted fault', ours: true }, savePoints: 0 };
        }
        await new Promise<void>((r) => input.signal.addEventListener('abort', () => r(), { once: true }));
        return { sessionId: `s-${input.turnId}`, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
      },
    }));
    let working = '';
    let faulty = '';
    try {
      await h.give(s.creatorId, 1000); // above zero again: new work may start (the paused one is resumed later by the dry worker's sweep)
      faulty = await startProject(s.page, h, { text: 'FAIL please.', wants: 'video' });
      await waitStatus(h, faulty, ['failed']);
      working = await startProject(s.page, h, { text: 'Keep working.', wants: 'video' });
      await waitStatus(h, working, ['running']);
      await s.page.goto('/');
      const states = await until(async () => {
        const st = await listStates(s.page);
        return st[working] === 'Working' ? st : null;
      }, 15_000);
      expect(states).toEqual({
        [withVideo]: 'Waiting for you +video',
        [waiting]: 'Waiting for you',
        [paused]: 'Paused: out of credits',
        [faulty]: 'Stopped by a fault',
        [working]: 'Working',
      });
      expect(Object.keys(states!)).not.toContain(others);
    } finally {
      await w.close();
    }
  });
});
