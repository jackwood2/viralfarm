// Render Verifier (2026-12-04): the sync check (REQ-TECH-40) given bad word timings, and a film whose picture
// does not cut where its shot list says. Some tests FAIL on purpose; each states the fault.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { checkSync, renderFilm } from '../worker/index.mjs';
import { tempDir, makeTone } from './helpers/worker-media';

const tmp = tempDir('rv-sync');
afterAll(() => tmp.remove());
const shots: [number, string][] = [[0, 'one'], [1.0, 'two']];
const beats = [{ shot: 'one', word: 0 }, { shot: 'two', word: 2 }];
const W = (list: [string, number, number][]) => list.map(([w, s, e]) => ({ w, s, e }));

describe('render-verify: the sync check', () => {
  it('coverage: missing word timings and a beat naming a missing word are refused', () => {
    expect(() => checkSync({ shots, beats, words: [], fps: 30, toleranceMs: 100 })).toThrow(/word timings/);
    expect(() => checkSync({ shots, beats, words: W([['one', 0, 0.3]]), fps: 30, toleranceMs: 100 })).toThrow(/word 2/);
    // a word with no start time fails the beat rather than passing it
    expect(checkSync({ shots, beats, words: [{ w: 'x', s: 0, e: 0.2 }, { w: 'y', s: 0.4, e: 0.6 }, { w: 'z', e: 1.2 } as any], fps: 30, toleranceMs: 100 }).ok).toBe(false);
  });

  it('FIXED in the fix round (was GAP) REQ-TECH-40: word timings out of order (a later word starting before an earlier one) are refused', () => {
    const words = W([['one', 0.0, 0.3], ['two', 1.5, 1.7], ['three', 1.0, 1.2]]);
    let r: any;
    try { r = checkSync({ shots, beats, words, fps: 30, toleranceMs: 100 }); } catch (e) { r = e; }
    console.log(`out-of-order words: ${r instanceof Error ? 'refused' : 'accepted, ok = ' + r.ok}`);
    expect(r).toBeInstanceOf(Error);
  });

  it('FIXED in the fix round (was GAP) REQ-TECH-40: word timings running past the end of the film are refused before drawing', async () => {
    const words = W([['one', 0.0, 0.3], ['two', 0.5, 0.8], ['three', 1.0, 1.2], ['four', 2.5, 3.4]]);
    const out = tmp.file('long.mp4');
    const res: any = await renderFilm({ film: '/tests/fixtures/render-verify/late-shot/film.js', draft: true, scale: 0.25, audio: makeTone(tmp.file('v.wav'), 1.9), out,
      beats, words }).catch((e: any) => e);
    console.log(`words past the film's end (2 s film, last word ends 3.4 s): ${res instanceof Error ? 'refused: ' + (res as any).code : 'rendered'}`);
    expect(res).toBeInstanceOf(Error);
  });

  it('FIXED in the fix round (was FAULT) REQ-TECH-40: a film whose picture cuts 300 ms after the time its shot list declares passes the sync check and renders', async () => {
    // the fixture declares shot "b" at 1.0 s but its picture changes at 1.3 s; the narration of "b" starts at 1.0 s
    const words = W([['one', 0.0, 0.3], ['two', 0.5, 0.8], ['three', 1.0, 1.2]]);
    const out = tmp.file('late.mp4');
    const res: any = await renderFilm({ film: '/tests/fixtures/render-verify/late-shot/film.js', draft: true, scale: 0.25, audio: makeTone(tmp.file('v2.wav'), 1.9), out,
      beats, words }).catch((e: any) => e);
    console.log(`late-cut film: ${res instanceof Error ? 'refused: ' + (res as any).code + ' ' + res.message.slice(0, 120) : 'rendered, sync ok = ' + res.sync.ok + ', beat b offset ' + res.sync.beats[1].offsetMs + ' ms'}`);
    expect(res).toBeInstanceOf(Error);
    expect(fs.existsSync(out)).toBe(false);
  });
});
