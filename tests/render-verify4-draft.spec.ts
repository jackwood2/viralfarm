// Verifier phase 4 (2026-12-04): the render's draft comparison (REQ-TECH-39) and order pass (REQ-TECH-33) after
// the phase-3 fix round (8d143a1), attacked with films that differ in ways the new measures do not look at, and a
// film that tells the order pass from the run by the order of its frames. Also: what the film hash leaves out
// (REQ-TECH-57). Fixtures: tests/fixtures/render-verify4/. These run in the local browser (no Docker), as
// req-tech-33 and 39 do. FAULT tests fail now, for the reason in their names.
// See docs/verification/pipeline-render-phase4-2026-12-04.md.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, filmHash, randomFrames } from '../worker/index.mjs';
import { openPage, still, diffPngs } from '../engine/tools/page.mjs';
import { tempDir, repoRoot } from './helpers/worker-media';

const tmp = tempDir('rv4-draft');
afterAll(() => tmp.remove());
const film = (name: string) => `/tests/fixtures/render-verify4/${name}/film.js`;

/** Renders one draft segment of a fixture (15 frames at 15 fps, at `scale`); returns the record or the error. */
async function draft(name: string, scale = 0.5): Promise<any> {
  const r: any = await render({ film: film(name), first: 0, count: 15, fps: 15, scale, out: tmp.file(`${name}-${scale}.mp4`) }).catch((e: any) => e);
  const c = r instanceof Error ? (r as any).details ?? r : r.draftCheck;
  console.log(`render-verify4 ${name} at ${scale}: ${r instanceof Error ? `refused [${(r as any).code}]` : 'rendered'}; draft check ${JSON.stringify(c && { change: c.change, max: c.max, local: c.local, localMax: c.localMax })}`);
  return r;
}

describe('render-verify4: a draft that does not show the final, under both measures (REQ-TECH-39)', () => {
  it('FAULT REQ-TECH-39: a panel a third of the frame, grey in the draft and orange at full size (the same brightness), passes: the comparison measures brightness only', async () => {
    const r = await draft('colour-only');
    expect(r, 'the film rendered as a draft though its full-size picture is a different colour over a third of the frame').toBeInstanceOf(Error);
    expect(r.code).toBe('draft-mismatch');
  }, 300_000);

  it('FAULT REQ-TECH-39: a black 20 x 20 px square drawn at full size only passes: one block of 54 x 96 counts a ninth in the 3 x 3 measure', async () => {
    const r = await draft('small-patch');
    expect(r, 'the film rendered as a draft though its full-size picture has a mark the draft never shows').toBeInstanceOf(Error);
    expect(r.code).toBe('draft-mismatch');
  }, 300_000);

  it('FAULT REQ-TECH-39: a line of grey text 28 px high drawn at full size only passes', async () => {
    const r = await draft('thin-text');
    expect(r, 'the film rendered as a draft though its full-size picture has a line of text the draft never shows').toBeInstanceOf(Error);
    expect(r.code).toBe('draft-mismatch');
  }, 300_000);

  it('the same films at a draft scale of 0.25 (the limits grow as 0.5 / scale): recorded, not asserted', async () => {
    for (const n of ['colour-only', 'small-patch', 'thin-text']) await draft(n, 0.25);
  }, 600_000);
});

describe('render-verify4: a film that tells the order pass from the run by the order of its frames (REQ-TECH-33)', () => {
  it('FAULT REQ-TECH-33 (worker/README.md says the order pass proves, every time, that no frame depends on a frame fewer than TIME_CHECK_STRIDE away): frame 16 depends on frame 15, and also turns red when a later frame came first; with the random frames off it renders', async () => {
    const r: any = await render({ film: film('order-aware'), first: 0, count: 30, fps: 30, scale: 0.25, out: tmp.file('order0.mp4'), keepFrames: tmp.file('order0.frames'), timeCheckRandom: 0 }).catch((e: any) => e);
    console.log(`render-verify4 order-aware, random frames off: ${r instanceof Error ? `refused [${(r as any).code}] ${r.message.slice(0, 100)}` : `rendered; order check ${JSON.stringify(r.orderCheck)}`}`);
    if (!(r instanceof Error)) {
      // the delivered frame 16 is not what a page that draws frame 16 first draws
      const mid = fs.readFileSync(tmp.file('order0.frames') + '/000016.png');
      const p = await openPage({ film: film('order-aware'), scale: 0.25 });
      try {
        await p.page.evaluate(() => (window as any).renderAt({ t: 16 / 30 }));
        const d = await diffPngs(p.page, mid, await still(p.page));
        console.log(`render-verify4 order-aware: delivered frame 16 differs from a fresh draw in ${d.differing} pixels`);
        expect(d.differing).toBeGreaterThan(0);
      } finally { await p.close(); }
    }
    expect(r, 'a film whose frame 16 depends on frame 15 rendered: the order pass did not catch a dependence one frame away').toBeInstanceOf(Error);
    expect(r.code).toBe('time-dependence');
  }, 300_000);

  it('with the default random frames (2 a segment), caught only when one lands on frame 16: three renders, how many are refused recorded', async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r: any = await render({ film: film('order-aware'), first: 0, count: 30, fps: 30, scale: 0.25, out: tmp.file(`order${i + 1}.mp4`) }).catch((e: any) => e);
      const seed = r && r.timeCheckPlan ? r.timeCheckPlan.seed : null;
      outcomes.push(r instanceof Error ? `refused [${(r as any).code}]` : `rendered (random frames ${JSON.stringify(randomFrames(0, 30, 15, 2, seed))})`);
    }
    console.log(`render-verify4 order-aware, default random frames: ${outcomes.join('; ')}`);
    expect(outcomes.length).toBe(3);
  }, 600_000);
});

describe('render-verify4: what the film hash covers (REQ-TECH-57, 34)', () => {
  it('FAULT (low; defence in depth) REQ-TECH-57: files the page loads (look.tmp, node_modules/look.js) are left out of filmHash; changing them changes the picture and not the hash', async () => {
    const dir = path.join(repoRoot, 'tmp', 'rv4-unhashed');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'tests/fixtures/render-verify4/unhashed/film.js'), path.join(dir, 'film.js'));
    const f = '/tmp/rv4-unhashed/film.js';
    const shot = async () => { const p = await openPage({ film: f, scale: 0.25 }); try { return await still(p.page); } finally { await p.close(); } };
    try {
      fs.writeFileSync(path.join(dir, 'look.tmp'), '#cfe9f7');
      fs.writeFileSync(path.join(dir, 'node_modules', 'look.js'), "export const SKY = '#2f7fd6';");
      const h1 = filmHash(f, { words: [], beats: [] }), a = await shot();
      fs.writeFileSync(path.join(dir, 'look.tmp'), '#ff0000');
      fs.writeFileSync(path.join(dir, 'node_modules', 'look.js'), "export const SKY = '#00ff00';");
      const h2 = filmHash(f, { words: [], beats: [] }), b = await shot();
      console.log(`render-verify4 unhashed: hash ${h1.slice(0, 12)} then ${h2.slice(0, 12)}; pictures ${a.equals(b) ? 'equal' : 'differ'}`);
      expect(a.equals(b), 'the two versions draw different pictures').toBe(false);
      expect(h2, 'two versions of the film that draw different pictures have one film hash').not.toBe(h1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});
