// REQ-TECH-40: "in sync" means that for every beat, the first frame of that beat's scene is within
// SYNC_TOLERANCE_MS of the start of that beat's narration, taken from the voiceover's word timings.
// RTM: for the sample film and its word timings, every beat's first frame is within the tolerance of its
// narration's start; a film shifted by more fails.
// Also: word timings that cannot be a voice's are refused, and at every shot a film declares a cut, the picture
// must really change sharply at that frame (worker/cuts.mjs), so the shot times the check rests on are true.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { syncReport, checkSync, renderFilm, config, measureCuts } from '../worker/index.mjs';
import { SAMPLE, SAMPLE_BEATS, sampleWords, fixtureFilm, tempDir, makeTone } from './helpers/worker-media';

const tmp = tempDir('tech40');
afterAll(() => tmp.remove());

describe('REQ-TECH-40 the voice is in sync with the beats', () => {
  it('SYNC_TOLERANCE_MS is 100 unless set', () => {
    expect(config().SYNC_TOLERANCE_MS).toBe(100);
  });

  it('every beat of the sample film starts within the tolerance of its narration', async () => {
    const r = await syncReport({ film: SAMPLE, beats: SAMPLE_BEATS, words: sampleWords(), fps: 30 });
    expect(r.ok).toBe(true);
    expect(r.beats.map((b: any) => b.shot)).toEqual(['hook', 'rise', 'land']);
    // rise starts at 2.45 s, so its first frame is frame 74 (2.467 s); "Up" starts at 2.56 s
    expect(r.beats[1]).toMatchObject({ firstFrame: 74, narrationStart: 2.56 });
    for (const b of r.beats) expect(Math.abs(b.offsetMs)).toBeLessThanOrEqual(100);
    // the landing is a declared cut and the picture cuts there; the rise is declared continuous, so not measured
    expect(r.cuts!.map((c: any) => [c.shot, c.kind, c.frame, c.ok])).toEqual([['rise', 'continuous', 74, true], ['land', 'cut', 149, true]]);
  });

  it('the same film shifted 0.2 s late fails, naming the beat', async () => {
    const r = await syncReport({ film: fixtureFilm('sample-shifted'), beats: SAMPLE_BEATS, words: sampleWords(), fps: 30 });
    expect(r.ok).toBe(false);
    expect(r.failures.map((b: any) => b.shot)).toEqual(['rise', 'land']);
    // and the pipeline refuses to render it, before drawing anything
    const out = tmp.file('shifted.mp4');
    const t0 = Date.now();
    const err = await renderFilm({ film: fixtureFilm('sample-shifted'), draft: true, audio: makeTone(tmp.file('v.wav'), 6.6), out, beats: SAMPLE_BEATS, words: sampleWords() }).catch((e: any) => e);
    expect(err.code).toBe('sync');
    expect(err.message).toMatch(/rise.*"Up"/);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('a beat is checked against the frame grid, and a beat naming no shot or word is an error', () => {
    const words = [{ w: 'a', s: 0, e: 0.2 }, { w: 'b', s: 1.0, e: 1.2 }];
    // shot at 0.95 s: at 30 fps its first frame is 29 (0.9667 s), 33 ms before "b"
    expect(checkSync({ shots: [[0, 'x'], [0.95, 'y']], beats: [{ shot: 'x', word: 0 }, { shot: 'y', word: 1 }], words, fps: 30, toleranceMs: 100 }).ok).toBe(true);
    // shot at 0.85 s: its first frame is 26 (0.8667 s), 133 ms before "b"
    expect(checkSync({ shots: [[0, 'x'], [0.85, 'y']], beats: [{ shot: 'y', word: 1 }], words, fps: 30, toleranceMs: 100 }).ok).toBe(false);
    expect(() => checkSync({ shots: [[0, 'x']], beats: [{ shot: 'nope', word: 0 }], words, fps: 30, toleranceMs: 100 })).toThrow(/nope/);
    expect(() => checkSync({ shots: [[0, 'x']], beats: [{ shot: 'x', word: 5 }], words, fps: 30, toleranceMs: 100 })).toThrow(/word 5/);
  });

  it('word timings out of order, overlapping impossibly, ending before they start, or running past the film are refused', () => {
    const shots: [number, string][] = [[0, 'x'], [1.0, 'y']];
    const beats = [{ shot: 'x', word: 0 }, { shot: 'y', word: 1 }];
    const W = (l: [string, number, number][]) => l.map(([w, s, e]) => ({ w, s, e }));
    const run = (words: any, end: number | null = 2) => () => checkSync({ shots, beats, words, fps: 30, toleranceMs: 100, end });
    expect(run(W([['a', 0, 0.2], ['b', 1.0, 1.2], ['c', 0.9, 1.0]]))).toThrow(/out of order: word 2/);
    expect(run(W([['a', 0, 0.6], ['b', 0.5, 1.2]]))).toThrow(/overlap impossibly/);
    expect(run(W([['a', 0, 0.6], ['b', 0.57, 1.2]]))).not.toThrow();          // a 30 ms overlap, as aligners round
    expect(run(W([['a', 0.3, 0.2], ['b', 1.0, 1.2]]))).toThrow(/ends before it starts/);
    expect(run(W([['a', 0, 0.2], ['b', 1.0, 2.4]]))).toThrow(/past the film's end/);
    expect(run(W([['a', 0, 0.2], ['b', 1.0, 2.4]]), null)).not.toThrow();     // without the film's length, not judged
  });

  it('a film whose picture cuts 300 ms after its declared cut is refused before drawing; declared where it cuts, it passes', async () => {
    const words = [{ w: 'one', s: 0, e: 0.3 }, { w: 'two', s: 0.5, e: 0.8 }, { w: 'three', s: 1.0, e: 1.2 }];
    const beats = [{ shot: 'one', word: 0 }, { shot: 'two', word: 2 }];
    const out = tmp.file('late.mp4');
    const err = await renderFilm({ film: fixtureFilm('cut-late'), draft: true, audio: makeTone(tmp.file('v3.wav'), 1.9), out, beats, words }).catch((e: any) => e);
    expect(err.code).toBe('sync');
    expect(err.message).toMatch(/shot "two" is declared to cut at frame 15, but the picture changes by [0-9.]+ there, against [0-9.]+ before/);
    expect(fs.existsSync(out)).toBe(false);
    const honest = await syncReport({ film: '/tests/fixtures/films/cut-late/honest.js', beats, words: words.map((w, i) => (i === 2 ? { ...w, s: 1.3, e: 1.5 } : w)), fps: 30, scale: 0.25 });
    expect(honest.ok).toBe(true);
    expect(honest.cuts![0]).toMatchObject({ shot: 'two', frame: 39, ok: true });
  });

  it('a shot marked continuous may not hide a hard cut near its start, and its subjects must be on screen from its first frame', async () => {
    const shots = [[0, 'one'], [1.0, 'two', 'continuous']];
    const p = { page: null, end: 2, shots, kinds: { one: 'cut', two: 'continuous' } } as any;
    // a stand-in page whose "pictures" are one brightness each (the byte drawn), so the guard's measure is exact:
    // a picture that cuts hard at frame 39 (1.3 s), unchanged everywhere else
    const pic = (n: number) => Buffer.from(String(n >= 39 ? 1 : 0));
    const page = { evaluate: async (_f: unknown, [b64]: [string]) => Array(54 * 96).fill(30 * Number(Buffer.from(b64, 'base64').toString())) };
    const fake = async (draw: any, pose: any) => measureCuts({ p: { ...p, page }, fps: 30, ratio: 1.5, floor: 1, contRatio: 3, window: 1, draw, pose });
    const cuts = await fake(async (n: number) => pic(n), null);
    expect(cuts[0]).toMatchObject({ shot: 'two', kind: 'continuous', ok: false });
    expect(cuts[0].why).toMatch(/hard cut at frame 39/);
    // no cut, but its subject appears only later
    const flat = async () => Buffer.from('0');
    const things = async (n: number) => ({ things: n >= 40 ? [{ name: 'the car', frac: 1 }] : [] });
    const late = await fake(flat, things);
    expect(late[0].why).toMatch(/"the car" on screen half a second into the shot but not at its first frame 30/);
  });

  it('a render without beats and word timings is refused unless the sync check is explicitly skipped', async () => {
    await expect(renderFilm({ film: SAMPLE, draft: true, audio: makeTone(tmp.file('v2.wav'), 6.6), out: tmp.file('n.mp4') })).rejects.toThrow(/beats/);
  });
});
