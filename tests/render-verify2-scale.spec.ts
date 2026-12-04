// Verifier phase 2 (2026-12-04): the engine's new scale option (REQ-TECH-39, 32, 33).
import { describe, it, expect, afterAll } from 'vitest';
import { render, openFilm } from '../worker/index.mjs';
import { tempDir, SAMPLE } from './helpers/worker-media';

const tmp = tempDir('rv2-scale');
afterAll(() => tmp.remove());

describe('render-verify2: drawing at a scale', () => {
  it('coverage: odd scales give even sizes, and each segment passes its own time check (frames from time alone at that scale)', async () => {
    for (const [scale, w, h] of [[0.3342592, 360, 642], [0.37, 400, 710], [0.123, 132, 236]] as const) {
      const r: any = await render({ film: SAMPLE, first: 15, count: 15, scale, fps: 30, out: tmp.file(`s${scale}.mp4`) });
      expect([r.width, r.height]).toEqual([w, h]);
      expect(r.timeCheck.every((c: any) => c.differing === 0)).toBe(true);
    }
  }, 300_000);

  it('coverage: shots, film length, lettering boxes and thing boxes are the same at scale 1 and 0.5 (all in 1080 x 1920 units)', async () => {
    const at = async (scale: number) => {
      const p: any = await openFilm({ film: SAMPLE, scale });
      try {
        const out = [];
        for (const t of [0.5, 3.0, 6.0]) out.push(await p.page.evaluate((t: number) => { const r = (window as any).renderAt({ t }); return { shot: r.shot, letters: r.letters.map((l: any) => [l.kind, l.text, l.box]), things: r.things.map((x: any) => [x.name, x.box, x.ok]) }; }, t));
        return { shots: p.shots, end: p.end, out };
      } finally { await p.close(); }
    };
    const a = await at(1), b = await at(0.5);
    expect(b.shots).toEqual(a.shots);
    expect(b.end).toBe(a.end);
    expect(b.out.map((o) => o.shot)).toEqual(a.out.map((o) => o.shot));
    expect(b.out.map((o) => o.things)).toEqual(a.out.map((o) => o.things));
    // lettering is measured by the browser at each size: allow a pixel or two of rounding
    a.out.forEach((o, i) => o.letters.forEach((l: any, j: number) => {
      const m = b.out[i].letters[j];
      expect(m[1]).toBe(l[1]);
      l[2].forEach((v: number, k: number) => expect(Math.abs(v - m[2][k])).toBeLessThanOrEqual(3));
    }));
  }, 120_000);

  it('FAULT (minor) REQ-TECH-32: a scale so small that the frame has no width is accepted as valid input and fails with the browser tool\'s own error, not a bad-input refusal', async () => {
    const e: any = await render({ film: SAMPLE, first: 0, count: 1, scale: 0.0009, fps: 30, out: tmp.file('tiny.mp4') }).catch((x) => x);
    console.log(`scale 0.0009: ${e.code}: ${String(e.message).slice(0, 120)}`);
    expect(e.code).toBe('bad-input');
  }, 60_000);
});
