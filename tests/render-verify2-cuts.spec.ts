// Verifier phase 2 (2026-12-04): the cut guard (worker/cuts.mjs, REQ-TECH-40, decision 43) and the draft (REQ-TECH-39).
// FAULT tests fail now, for the reason in their names; the rest pass and stay as coverage.
import { describe, it, expect, afterAll } from 'vitest';
import { renderFilm, render } from '../worker/index.mjs';
import { tempDir, makeTone, frameHashes } from './helpers/worker-media';
import { execFileSync } from 'node:child_process';

const tmp = tempDir('rv2-cuts');
afterAll(() => tmp.remove());
const fx = (name: string) => `/tests/fixtures/render-verify2/${name}/film.js`;
const words = [{ w: 'one', s: 0.0, e: 0.5 }, { w: 'two', s: 1.0, e: 1.5 }];
const draft = (film: string, second: string, out: string, first = 'one') => renderFilm({ film, audio: makeTone(tmp.file(`${out}.wav`), 1.9), out: tmp.file(`${out}.mp4`), draft: true,
  beats: [{ shot: first, word: 0 }, { shot: second, word: 1 }], words, lengthBounds: { min: 1, max: 10 } })
  .then((r: any): any => ({ ok: true, cuts: r.sync?.cuts }), (e: any): any => ({ ok: false, code: e.code, msg: String(e.message).slice(0, 200), cuts: e.detail?.cuts }));

describe('render-verify2: the cut guard', () => {
  it('coverage: the first phase\'s late-cut film is refused; declared where it cuts, it renders', async () => {
    const bad = await renderFilm({ film: '/tests/fixtures/films/cut-late/film.js', audio: makeTone(tmp.file('cl.wav'), 1.9), out: tmp.file('cl.mp4'), draft: true, beats: [{ shot: 'one', word: 0 }, { shot: 'two', word: 1 }], words, lengthBounds: { min: 1, max: 10 } }).catch((e: any) => e);
    expect(bad.code).toBe('sync');
  }, 120_000);

  it('FAULT REQ-TECH-40 (decision 43): marking the late shot `continuous` switches the guard off; the film whose picture changes 300 ms after its declared beat renders with offset 0', async () => {
    const r = await draft(fx('continuous-dodge'), 'two', 'dodge');
    console.log(`continuous-dodge: ${r.ok ? 'RENDERED' : r.code}`);
    expect(r.ok).toBe(false);
  }, 120_000);

  it('FAULT REQ-TECH-40: an honest hard cut between two similar pictures (change 3.8 against 0.27 around it, 14 times the motion) is refused by the absolute threshold CUT_MIN_CHANGE = 8', async () => {
    const r = await draft(fx('similar-cut-tight'), 'closer', 'tight', 'wide');
    console.log(`similar-cut-tight: ${r.ok ? 'rendered' : `${r.code}: ${r.msg}`}`);
    expect(r.ok).toBe(true);
  }, 120_000);

  it('coverage: the slightly larger similar cut (8.06 against 0.14) passes, by a margin of 0.06', async () => {
    const r = await draft(fx('similar-cut'), 'closer', 'similar', 'wide');
    expect(r.ok).toBe(true);
  }, 120_000);
});

describe('render-verify2: draft and final of one film (REQ-TECH-39)', () => {
  it('FAULT REQ-TECH-39: a film that lays out by the page\'s width shows different things in the draft (which the check stage inspects) and the final; nothing compares them', async () => {
    const f = await render({ film: fx('reads-viewport'), first: 0, count: 1, scale: 1, fps: 30, out: tmp.file('vp-final.mp4') });
    const d = await render({ film: fx('reads-viewport'), first: 0, count: 1, scale: 0.5, fps: 15, out: tmp.file('vp-draft.mp4') });
    // the final's frame shrunk to the draft's size, compared with the draft's frame: mean absolute difference of luma
    const lum = (file: string, scale: boolean) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `${scale ? 'scale=540:960,' : ''}format=gray`, '-frames:v', '1', '-f', 'rawvideo', '-']);
    const a = lum(tmp.file('vp-final.mp4'), true), b = lum(tmp.file('vp-draft.mp4'), false);
    let sum = 0; for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    const mad = sum / a.length;
    // the control: the sample film at 1.0 s, final against draft, agrees to within drawing and encoding noise
    await render({ film: '/engine/films/sample/film.js', first: 30, count: 1, scale: 1, fps: 30, out: tmp.file('s-final.mp4') });
    await render({ film: '/engine/films/sample/film.js', first: 15, count: 1, scale: 0.5, fps: 15, out: tmp.file('s-draft.mp4') });
    const c = lum(tmp.file('s-final.mp4'), true), e = lum(tmp.file('s-draft.mp4'), false);
    let s2 = 0; for (let i = 0; i < c.length; i++) s2 += Math.abs(c[i] - e[i]);
    console.log(`draft vs final, mean luma difference: reads-viewport ${mad.toFixed(2)}; the sample (control) ${(s2 / c.length).toFixed(2)} (renders succeeded: ${!!f && !!d})`);
    expect(s2 / c.length).toBeLessThan(4);
    expect(mad).toBeLessThan(Math.max(4, 2 * (s2 / c.length)));
    void frameHashes;
  }, 120_000);
});
