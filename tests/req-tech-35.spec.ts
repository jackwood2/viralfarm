// REQ-TECH-35: the voiceover and any sound are mixed into one audio track, encoded once, attached when the
// segments are joined, never cut into chunks; the video's and the audio's lengths differ by at most a frame.
// RTM: the joined file has one audio track whose length is within one frame of the video's.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { render, join } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone, probeJson } from './helpers/worker-media';

const tmp = tempDir('tech35');
afterAll(() => tmp.remove());
const FPS = 30;
const segs = [tmp.file('a.mp4'), tmp.file('b.mp4')];

beforeAll(async () => {
  await render({ film: SAMPLE, first: 0, count: 30, scale: 0.25, fps: FPS, out: segs[0] });
  await render({ film: SAMPLE, first: 30, count: 15, scale: 0.25, fps: FPS, out: segs[1] });
}, 300_000);

const lengths = (file: string) => {
  const j = probeJson(file);
  const v = j.streams.filter((s: any) => s.codec_type === 'video');
  const a = j.streams.filter((s: any) => s.codec_type === 'audio');
  return { v, a, vSec: Number(v[0].duration), aSec: a[0] ? Number(a[0].duration) : NaN };
};

describe('REQ-TECH-35 one audio track, encoded once, within a frame of the picture', () => {
  it('segments carry no audio; the joined file has one AAC track within one frame of the video', async () => {
    for (const s of segs) expect(probeJson(s).streams.filter((x: any) => x.codec_type === 'audio')).toEqual([]);
    const out = tmp.file('j.mp4');
    await join({ segments: segs, audio: makeTone(tmp.file('v1.wav'), 1.2), out });
    const { v, a, vSec, aSec } = lengths(out);
    expect(v).toHaveLength(1);
    expect(a).toHaveLength(1);
    expect(a[0].codec_name).toBe('aac');
    expect(vSec).toBeCloseTo(45 / FPS, 3);
    expect(Math.abs(aSec - vSec)).toBeLessThanOrEqual(1 / FPS);
  });

  it('a voice and a sound are mixed into one track', async () => {
    const out = tmp.file('mix.mp4');
    await join({ segments: segs, audio: [makeTone(tmp.file('v2.wav'), 1.4), makeTone(tmp.file('s2.wav'), 0.5, 880)], out });
    const { a, vSec, aSec } = lengths(out);
    expect(a).toHaveLength(1);
    expect(Math.abs(aSec - vSec)).toBeLessThanOrEqual(1 / FPS);
  });

  it('a voice longer than the picture by more than a frame is refused, not cut', async () => {
    await expect(join({ segments: segs, audio: makeTone(tmp.file('long.wav'), 1.6), out: tmp.file('long.mp4') })).rejects.toThrow(/longer than the picture/);
  });
});
