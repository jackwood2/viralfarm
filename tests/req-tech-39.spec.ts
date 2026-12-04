// REQ-TECH-39: a draft render uses the same command at DRAFT_SCALE and DRAFT_FPS; the final render at full
// size happens once, after the check passes.
// RTM: a draft render of the sample film has the draft size and frame rate and the same length in seconds
// as the final.
import { describe, it, expect, afterAll } from 'vitest';
import { renderFilm, filmInfo, filmFrames, config } from '../worker/index.mjs';
import { SAMPLE, SAMPLE_BEATS, sampleWords, tempDir, makeTone, probeJson } from './helpers/worker-media';

const tmp = tempDir('tech39');
afterAll(() => tmp.remove());

describe('REQ-TECH-39 the draft render', () => {
  it('has the draft size and rate and the final\'s length in seconds', async () => {
    const { DRAFT_SCALE, DRAFT_FPS } = config();
    expect(DRAFT_SCALE).toBeLessThan(1);
    expect(DRAFT_FPS).toBeLessThan(30);
    const info = await filmInfo({ film: SAMPLE });
    const finalSeconds = filmFrames(info.end, 30) / 30;
    const r = await renderFilm({ film: SAMPLE, draft: true, audio: makeTone(tmp.file('v.wav'), 6.6), out: tmp.file('draft.mp4'), beats: SAMPLE_BEATS, words: sampleWords(), concurrency: 2 });
    const v = probeJson(r.file).streams.find((s: any) => s.codec_type === 'video');
    expect([v.width, v.height]).toEqual([Math.round(1080 * DRAFT_SCALE / 2) * 2, Math.round(1920 * DRAFT_SCALE / 2) * 2]);
    expect(v.r_frame_rate).toBe(`${DRAFT_FPS}/1`);
    expect(Math.abs(Number(v.duration) - finalSeconds)).toBeLessThanOrEqual(1 / DRAFT_FPS);
    expect(r.record.draft).toBe(true);
    // the same command: every segment is a render() segment with the draft's scale and rate
    expect(r.segmentRecords.length).toBeGreaterThan(1);
    for (const s of r.segmentRecords) expect(s).toMatchObject({ kind: 'segment', scale: DRAFT_SCALE, fps: DRAFT_FPS });
  });

  it('DRAFT_SCALE and DRAFT_FPS are read from the environment', () => {
    const old = { ...process.env };
    try {
      process.env.DRAFT_SCALE = '0.25';
      process.env.DRAFT_FPS = '10';
      expect(config()).toMatchObject({ DRAFT_SCALE: 0.25, DRAFT_FPS: 10 });
    } finally {
      process.env = old;
    }
  });
});
