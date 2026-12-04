// REQ-TECH-40: "in sync" means that for every beat, the first frame of that beat's scene is within
// SYNC_TOLERANCE_MS of the start of that beat's narration, taken from the voiceover's word timings.
// RTM: for the sample film and its word timings, every beat's first frame is within the tolerance of its
// narration's start; a film shifted by more fails.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { syncReport, checkSync, renderFilm, config } from '../worker/index.mjs';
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

  it('a render without beats and word timings is refused unless the sync check is explicitly skipped', async () => {
    await expect(renderFilm({ film: SAMPLE, draft: true, audio: makeTone(tmp.file('v2.wav'), 6.6), out: tmp.file('n.mp4') })).rejects.toThrow(/beats/);
  });
});
