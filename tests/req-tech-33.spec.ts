// REQ-TECH-33: a frame depends only on its time; a film for which this is not true fails the render.
// RTM: a frame drawn first by a fresh browser equals the same frame drawn mid-run; a deliberately
// history-dependent fixture film fails the render.
// A render draws again, each by a page in a new browser context (no storage, no history): every keyframe-grid
// frame inside its range (where any chunk could start), the frame just after its range (where the next chunk
// starts), sampled frames and frames picked at random from a seed drawn for this render; and draws every frame of
// the range twice more at a low resolution, forwards and backwards, comparing them (the order check).
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, checkedFrames, randomFrames } from '../worker/index.mjs';
import { openPage } from '../engine/tools/page.mjs';
import { SAMPLE, fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech33');
afterAll(() => tmp.remove());

describe('REQ-TECH-33 a frame depends only on its time', () => {
  it('which frames are checked: every keyframe-grid frame after the first, the next chunk\'s first frame, and samples', () => {
    expect(checkedFrames(60, 30, 1, 15, 210)).toEqual({ frames: [90, 89, 75], tail: 90 });
    expect(checkedFrames(0, 60, 2, 15, 60)).toEqual({ frames: [59, 45, 30, 29, 15], tail: null });
    expect(checkedFrames(45, 1, 1, 15, 46)).toEqual({ frames: [], tail: null });
  });

  it('the sample film\'s checked frames, drawn mid-run and by a fresh page, are identical', async () => {
    // frames 60 to 89 run into the fast move with motion blur (from 2.45 s), the heaviest part of the sample
    const rec = await render({ film: SAMPLE, first: 60, count: 30, scale: 0.25, out: tmp.file('s.mp4'), timeCheckFrames: 3 });
    const frames = rec.timeCheck.map((c: any) => c.frame);
    for (const n of [90, 89, 79, 75, 69]) expect(frames).toContain(n);
    // two more, at random between grid points, from the seed recorded for this render
    expect(rec.timeCheckPlan.seed).toMatch(/^[0-9a-f]{8}$/);
    const random = randomFrames(60, 30, 15, 2, rec.timeCheckPlan.seed);
    expect(random).toHaveLength(2);
    for (const n of random) { expect(frames).toContain(n); expect(n % 15).not.toBe(0); }
    for (const c of rec.timeCheck) expect(c.differing).toBe(0);
    // every frame drawn forwards and backwards at a low resolution, identical
    expect(rec.orderCheck).toEqual({ frames: 30, scale: 0.125, full: false, differing: 0 });
    expect(rec.tail!.frame).toBe(90);
    expect(rec.head.frame).toBe(60);
  });

  it('a history-dependent film fails the render, naming the frame and how many pixels differ', async () => {
    const out = tmp.file('h.mp4');
    const err = await render({ film: fixtureFilm('history-dependent'), first: 0, count: 8, scale: 0.25, out }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('time-dependence');
    expect(err.message).toMatch(/frame \d+ .*differs .* in \d+ pixels/);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(out + '.json')).toBe(false);
  });

  it('a film whose history shows only at a chunk boundary fails, in one piece (at the grid frame) and as the chunk before it (at its tail)', async () => {
    const film = fixtureFilm('history-at-boundary');
    const whole: any = await render({ film, first: 0, count: 60, scale: 0.25, out: tmp.file('b_whole.mp4') }).catch((e: any) => e);
    expect(whole.code).toBe('time-dependence');
    // the dependent frames are 30 to 36: the grid frame 30 always catches it, unless a random frame among them
    // (checked first, the checks running latest first) catches it before
    expect(whole.message).toMatch(/^frame 3[0-6] .* in \d+ pixels/);
    const before: any = await render({ film, first: 0, count: 30, scale: 0.25, out: tmp.file('b_a.mp4') }).catch((e: any) => e);
    expect(before.code).toBe('time-dependence');
    expect(before.message).toMatch(/^frame 30 .*the next chunk would start with a different picture/);
  });

  it('a film whose history shows only between grid frames fails: the order check draws every frame with another history', async () => {
    const e: any = await render({ film: fixtureFilm('history-between-grid'), first: 0, count: 60, scale: 0.25, out: tmp.file('bg.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('time-dependence');
    expect(e.message).toMatch(/^frame 2[0-5] /);
  });

  it('a film that keeps its history in sessionStorage fails: fresh pages are new browser contexts, and storage is refused to films', async () => {
    const e: any = await render({ film: fixtureFilm('remembers-in-storage'), first: 0, count: 30, scale: 0.25, out: tmp.file('mem.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('time-dependence');
    const p = await openPage({ film: SAMPLE });
    try {
      const got = await p.page.evaluate(() => ['localStorage', 'sessionStorage', 'indexedDB', 'caches'].map((n) => { try { return (window as any)[n] ? `${n}: available` : `${n}: none`; } catch (e: any) { return `${n}: refused`; } }));
      expect(got).toEqual(['localStorage: refused', 'sessionStorage: refused', 'indexedDB: refused', 'caches: refused']);
    } finally { await p.close(); }
  });

  it('a new seed for every render, and the full option checks every frame at the segment\'s own size', async () => {
    const a = await render({ film: SAMPLE, first: 0, count: 15, scale: 0.25, out: tmp.file('f1.mp4') });
    const b = await render({ film: SAMPLE, first: 0, count: 15, scale: 0.25, out: tmp.file('f2.mp4'), fullTimeCheck: true });
    expect(a.timeCheckPlan.seed).not.toBe(b.timeCheckPlan.seed);
    expect(b.orderCheck).toEqual({ frames: 15, scale: 0.25, full: true, differing: 0 });
  });

  it('the check cannot be switched off by asking for zero sampled frames', async () => {
    await expect(render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('z.mp4'), timeCheckFrames: 0 })).rejects.toThrow(/timeCheckFrames/);
  });
});
