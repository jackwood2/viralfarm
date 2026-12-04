// REQ-TECH-31: the final video is one MP4 file: H.264 at 1080 x 1920, 30 frames a second, yuv420p, AAC
// audio, written so that it starts playing before it has fully downloaded; its length is between
// MIN_VIDEO_SECONDS and MAX_VIDEO_SECONDS.
// RTM: the final file's container, codec, size, frame rate, pixel format and audio codec are as stated, and
// the index is at the front of the file.
// The one full-size render in the suite: the whole sample film at 1080 x 1920, 30 fps.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { renderFilm, join, config, topLevelBoxes } from '../worker/index.mjs';
import { SAMPLE, SAMPLE_BEATS, sampleWords, tempDir, makeTone, probeJson } from './helpers/worker-media';

const tmp = tempDir('tech31');
afterAll(() => tmp.remove());
let r: any;
let voice = '';

beforeAll(async () => {
  voice = makeTone(tmp.file('voice.wav'), 6.6);
  r = await renderFilm({ film: SAMPLE, audio: voice, out: tmp.file('final.mp4'), beats: SAMPLE_BEATS, words: sampleWords(), concurrency: 3, keepSegments: true });
}, 900_000);

describe('REQ-TECH-31 the final file', () => {
  it('is one MP4: H.264 High, 1080 x 1920, 30 fps, yuv420p, and one AAC track', () => {
    const j = probeJson(r.file);
    expect(j.format.format_name).toMatch(/mp4/);
    expect(j.format.tags.major_brand).toBe('isom');
    const v = j.streams.filter((s: any) => s.codec_type === 'video');
    const a = j.streams.filter((s: any) => s.codec_type === 'audio');
    expect(v).toHaveLength(1);
    expect(a).toHaveLength(1);
    expect(v[0]).toMatchObject({ codec_name: 'h264', profile: 'High', width: 1080, height: 1920, pix_fmt: 'yuv420p', r_frame_rate: '30/1', avg_frame_rate: '30/1' });
    expect(Number(v[0].nb_read_frames)).toBe(210);
    expect(a[0]).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
    expect(j.streams.length).toBe(2);
    // reported, not asserted: the bit rate (YouTube's guide for 1080p is about 8 Mbps)
    console.log(`final: ${(Number(j.format.size) / 1e6).toFixed(1)} MB, ${(Number(j.format.bit_rate) / 1e6).toFixed(1)} Mbps, ${j.format.duration} s`);
  });

  it('has its index (moov) before its media data (mdat), so it plays before it has downloaded', () => {
    const boxes = topLevelBoxes(r.file).map((b: any) => b.type);
    expect(boxes).toContain('moov');
    expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
  });

  it('has a length within MIN_VIDEO_SECONDS and MAX_VIDEO_SECONDS', () => {
    const { MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS } = config();
    const sec = Number(probeJson(r.file).format.duration);
    expect(sec).toBeGreaterThanOrEqual(MIN_VIDEO_SECONDS);
    expect(sec).toBeLessThanOrEqual(MAX_VIDEO_SECONDS);
    expect(r.record.seconds).toBeCloseTo(7, 5);
  });

  it('a film outside the length bounds is refused', async () => {
    const out = tmp.file('short.mp4');
    await expect(join({ segments: r.segments, audio: voice, out, lengthBounds: { min: 1, max: 5 } })).rejects.toThrow(/7\.0+ s.*between 1 and 5/);
    await expect(join({ segments: r.segments, audio: voice, out, lengthBounds: { min: 10, max: 60 } })).rejects.toThrow(/between 10 and 60/);
    expect(fs.existsSync(out)).toBe(false);
  });
});
