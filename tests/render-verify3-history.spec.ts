// Verifier phase 3 (2026-12-04): the second render fix round's time check (REQ-TECH-33, 34) and draft check
// (REQ-TECH-39), attacked with films that keep history, or change with the drawing size, in ways the new checks
// do not look at. Fixtures: tests/fixtures/render-verify3/. FAULT tests fail now, for the reason in their names;
// where the fault is caught only by chance (a frame picked at random), the test says how often.
// See docs/verification/render-host-pipeline-phase3-2026-12-04.md.
import { describe, it, expect, afterAll } from 'vitest';
import { render, join, randomFrames } from '../worker/index.mjs';
import { openPage, still, diffPngs } from '../engine/tools/page.mjs';
import { tempDir, makeTone, frameHashes } from './helpers/worker-media';

const tmp = tempDir('rv3-history');
afterAll(() => tmp.remove());
const film = (name: string) => `/tests/fixtures/render-verify3/${name}/film.js`;

/** Frame n drawn by a fresh page (nothing drawn before it but the page's own frame 0), at `scale`. */
async function freshFrame(name: string, n: number, scale = 0.25, fps = 30): Promise<Buffer> {
  const p = await openPage({ film: film(name), scale });
  try { await p.page.evaluate((t: number) => (window as any).renderAt({ t }), n / fps); return await still(p.page); } finally { await p.close(); }
}

describe('render-verify3: history the order check cannot see (REQ-TECH-33, 34)', () => {
  it('FAULT REQ-TECH-33 (escapes about 96 % of renders): a frame that depends on its neighbours in either order (frame 16 red if 14 or 18 was drawn first) passes the order check; only a random frame can catch it', async () => {
    const out = tmp.file('sym.mp4');
    const r: any = await render({ film: film('history-symmetric'), first: 0, count: 60, scale: 0.25, out, keepFrames: tmp.file('sym.frames') }).catch((e: any) => e);
    const random = r && r.timeCheckPlan ? randomFrames(0, 60, 15, 2, r.timeCheckPlan.seed) : null;
    console.log(`render-verify3 symmetric: ${r instanceof Error ? `refused: ${r.message.slice(0, 120)}` : `rendered; random frames checked ${JSON.stringify(random)}; order check ${JSON.stringify(r.orderCheck)}`}`);
    if (!(r instanceof Error)) {
      // the segment's frame 16 is not the frame a fresh page draws at that time
      const fs = await import('node:fs');
      const mid = fs.readFileSync(tmp.file('sym.frames') + '/000016.png');
      const fresh = await freshFrame('history-symmetric', 16);
      const p = await openPage({ film: film('history-symmetric'), scale: 0.25 });
      try { const d = await diffPngs(p.page, mid, fresh); console.log(`render-verify3 symmetric: frame 16 in the segment differs from a fresh draw in ${d.differing} pixels`); expect(d.differing).toBeGreaterThan(0); } finally { await p.close(); }
    }
    expect(r, 'the history-dependent film rendered').toBeInstanceOf(Error);
    expect(r.code).toBe('time-dependence');
  }, 300_000);

  it('FAULT REQ-TECH-33/34 (escapes about 96 % of renders): a film that keeps no history at the order check\'s low resolution renders in one piece with history, and its chunks joined differ from it', async () => {
    const one: any = await render({ film: film('history-hides-from-order'), first: 0, count: 60, scale: 0.25, out: tmp.file('hide_one.mp4') }).catch((e: any) => e);
    console.log(`render-verify3 hides-from-order, one piece: ${one instanceof Error ? `refused (${one.message.slice(0, 100)})` : `rendered; random ${JSON.stringify(randomFrames(0, 60, 15, 2, one.timeCheckPlan.seed))}`}`);
    if (!(one instanceof Error)) {
      // the same film as four 15-frame chunks, joined
      const segs: string[] = [];
      for (let first = 0; first < 60; first += 15) {
        const s = tmp.file(`hide_${first}.mp4`);
        await render({ film: film('history-hides-from-order'), first, count: 15, scale: 0.25, out: s });
        segs.push(s);
      }
      const tone = makeTone(tmp.file('hide.wav'), 2);
      const joined = await join({ segments: segs, audio: tone, out: tmp.file('hide_joined.mp4') });
      const single = await join({ segments: [tmp.file('hide_one.mp4')], audio: tone, out: tmp.file('hide_single.mp4') });
      void joined; void single;
      const a = frameHashes(tmp.file('hide_joined.mp4')), b = frameHashes(tmp.file('hide_single.mp4'));
      const differ = a.map((h, i) => (h === b[i] ? -1 : i)).filter((i) => i >= 0);
      console.log(`render-verify3 hides-from-order: joined chunks and the one-piece render differ at frames ${JSON.stringify(differ)}`);
      expect(differ, 'two renders of one film, both accepted, differ').toEqual([]);
    }
    expect(one, 'the history-dependent film rendered in one piece').toBeInstanceOf(Error);
  }, 600_000);
});

describe('render-verify3: a draft that does not show the final (REQ-TECH-39)', () => {
  it('FAULT REQ-TECH-39: a small subject drawn in the middle in a draft and outside the safe area at full size passes the draft check every time (the check is a mean over the whole frame)', async () => {
    const r: any = await render({ film: film('draft-moves-subject'), first: 0, count: 15, fps: 15, scale: 0.5, out: tmp.file('moves.mp4') }).catch((e: any) => e);
    console.log(`render-verify3 draft-moves-subject: ${r instanceof Error ? `refused: ${r.message.slice(0, 160)}` : `rendered; draftCheck ${JSON.stringify(r.draftCheck)}`}`);
    expect(r, 'the draft rendered although its subject is elsewhere in the final').toBeInstanceOf(Error);
    expect(r.code).toBe('draft-mismatch');
  }, 300_000);

  it('FAULT REQ-TECH-39 (escapes about half of renders): a film whose final shows a big red box from 1 s and whose draft never does passes when the one frame compared falls before 1 s', async () => {
    // one 2 s draft segment at 15 fps: frames 0 to 29; frames 0 to 14 (before 1 s) agree: 15 of 30
    const results: string[] = [];
    let passed = 0;
    for (let i = 0; i < 4; i++) {
      const r: any = await render({ film: film('draft-differs-late'), first: 0, count: 30, fps: 15, scale: 0.5, out: tmp.file(`late${i}.mp4`) }).catch((e: any) => e);
      if (!(r instanceof Error)) passed++;
      results.push(r instanceof Error ? `refused (${(r as any).code})` : `rendered, compared frame ${r.draftCheck.frame}`);
    }
    console.log(`render-verify3 draft-differs-late: ${results.join('; ')}`);
    // half the renders are expected through: the test fails when any one of the four got through (94 %)
    expect(passed, 'a draft passed that does not show what its final shows').toBe(0);
  }, 600_000);
});
