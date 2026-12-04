// Verifier phase 2 (2026-12-04): the time check after the fix round (REQ-TECH-33, 34). FAULT tests fail now,
// for the reason in their names; the rest pass and stay as coverage.
import { describe, it, expect, afterAll } from 'vitest';
import { render, join } from '../worker/index.mjs';
import { tempDir, makeTone, frameHashes, SAMPLE } from './helpers/worker-media';

const tmp = tempDir('rv2-time');
afterAll(() => tmp.remove());
const fx = (name: string) => `/tests/fixtures/render-verify2/${name}/film.js`;
const opts = { scale: 0.25, fps: 30 } as const;

describe('render-verify2: frames depend only on their time', () => {
  it('coverage: the first phase\'s sparse-history film (dependence at a keyframe-grid frame) now fails the render', async () => {
    const e: any = await render({ film: '/tests/fixtures/render-verify/sparse-history/film.js', first: 0, count: 60, ...opts, out: tmp.file('sparse.mp4') }).catch((x) => x);
    expect(e.code).toBe('time-dependence');
  });

  it('FAULT REQ-TECH-33/34: history dependence only between keyframe-grid points passes every check; chunks joined differ from the one-piece render', async () => {
    const whole = await render({ film: fx('between-grid'), first: 0, count: 60, ...opts, out: tmp.file('bg-whole.mp4') }).then(() => 'rendered', (e: any) => e.code);
    const segs = [0, 15, 30, 45].map((f) => tmp.file(`bg-${f}.mp4`));
    const chunks = await Promise.all([0, 15, 30, 45].map((first, i) => render({ film: fx('between-grid'), first, count: 15, ...opts, out: segs[i] }).then(() => 'rendered', (e: any) => e.code)));
    let joined = 'not joined', differ: number[] = [];
    if (whole === 'rendered' && chunks.every((c) => c === 'rendered')) {
      await join({ segments: segs, audio: makeTone(tmp.file('v.wav'), 1.9), out: tmp.file('bg-joined.mp4') });
      const a = frameHashes(tmp.file('bg-whole.mp4')), b = frameHashes(tmp.file('bg-joined.mp4'));
      differ = a.map((h, i) => (h !== b[i] ? i : -1)).filter((i) => i >= 0);
      joined = 'joined';
    }
    console.log(`between-grid: one piece ${whole}; chunks ${chunks.join(', ')}; ${joined}; frames that differ: ${differ.join(', ')}`);
    // the row: a film for which "a frame depends only on its time" is not true fails the render
    expect(whole === 'time-dependence' || chunks.includes('time-dependence')).toBe(true);
  }, 300_000);

  it('FAULT REQ-TECH-33: a film that keeps its history in sessionStorage survives the check\'s reload and renders in one piece', async () => {
    const rec = await render({ film: fx('remembers-across-reload'), first: 0, count: 30, ...opts, out: tmp.file('mem.mp4') }).then((r: any) => r, (e: any) => e);
    // frame 15 drawn first by a really fresh browser (its own render) is blue; in the one-piece segment it is red
    const fresh = await render({ film: fx('remembers-across-reload'), first: 15, count: 1, ...opts, out: tmp.file('mem15.mp4') });
    const inRun = rec.code ? null : frameHashes(tmp.file('mem.mp4'))[15];
    console.log(`remembers-across-reload: one piece ${rec.code || 'rendered'}; frame 15 fresh ${fresh.head.png.slice(0, 12)}; same frame mid-run (decoded) ${String(inRun).slice(0, 12)} vs fresh (decoded) ${frameHashes(tmp.file('mem15.mp4'))[0].slice(0, 12)}`);
    expect(rec.code).toBe('time-dependence');
  }, 180_000);

  it('cost: how much of a render the time check takes (sample film, 2 s chunk at draft and at final size)', async () => {
    const rows: string[] = [];
    for (const [scale, fps] of [[0.5, 15], [1, 30]] as const) {
      const count = 2 * fps;
      const r: any = await render({ film: SAMPLE, first: 0, count, scale, fps, out: tmp.file(`cost-${scale}.mp4`) });
      const draw = r.drawMsPerFrame * count, checks = r.timeCheck.length;
      rows.push(`scale ${scale} @ ${fps} fps: ${count} frames, total ${r.totalMs} ms, drawing ${draw} ms, ${checks} frames redrawn by a fresh page (${r.timeCheck.map((c: any) => `${c.frame} ${c.why}`).join(', ')}), so everything else (page opens, reloads, redraws, comparisons, encode) ${r.totalMs - draw} ms = ${Math.round((100 * (r.totalMs - draw)) / r.totalMs)}% of the render`);
      expect(checks).toBeGreaterThanOrEqual(2);
    }
    console.log(rows.join('\n'));
  }, 600_000);
});
