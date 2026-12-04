// REQ-TECH-35: the voiceover and any sound are mixed into one audio track, encoded once, attached when the
// segments are joined, never cut into chunks; the video's and the audio's lengths differ by at most a frame.
// RTM: the joined file has one audio track whose length is within one frame of the video's.
// Also proven here, because a film whose audio was encoded per chunk and joined passed the earlier version of
// this test: the voice's onset lands on its own sample (not 21 ms late, the AAC priming of a second encode),
// both streams start at 0, and the track holds exactly the packets of one encode over the whole length.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { render, join, AAC_PRIMING } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone, makeVoiceWithOnset, onsetOf, packets, audioSamples, probeJson } from './helpers/worker-media';

const tmp = tempDir('tech35');
afterAll(() => tmp.remove());
const FPS = 30;
const segs = [tmp.file('a.mp4'), tmp.file('b.mp4')];

beforeAll(async () => {
  await render({ film: SAMPLE, first: 0, count: 30, scale: 0.25, fps: FPS, out: segs[0] });
  await render({ film: SAMPLE, first: 30, count: 15, scale: 0.25, fps: FPS, out: segs[1] });
}, 300_000);

const streams = (file: string) => {
  const j = probeJson(file);
  const v = j.streams.filter((s: any) => s.codec_type === 'video');
  const a = j.streams.filter((s: any) => s.codec_type === 'audio');
  return { v, a, vSec: Number(v[0].duration), aSec: a[0] ? Number(a[0].duration) : NaN };
};
const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

describe('REQ-TECH-35 one audio track, encoded once, within a frame of the picture', () => {
  it('segments carry no audio; the joined file has one AAC track within one frame of the video', async () => {
    for (const s of segs) expect(probeJson(s).streams.filter((x: any) => x.codec_type === 'audio')).toEqual([]);
    const out = tmp.file('j.mp4');
    await join({ segments: segs, audio: makeTone(tmp.file('v1.wav'), 1.2), out });
    const { v, a, vSec, aSec } = streams(out);
    expect(v).toHaveLength(1);
    expect(a).toHaveLength(1);
    expect(a[0].codec_name).toBe('aac');
    expect(vSec).toBeCloseTo(45 / FPS, 3);
    expect(Math.abs(aSec - vSec)).toBeLessThanOrEqual(1 / FPS);
  });

  it('the voice is on time to the sample, both streams start at 0, and the track is one encode over the whole length', async () => {
    // silence, then a tone from exactly 0.6 s (the chunks meet at 1.0 s)
    const voice = makeVoiceWithOnset(tmp.file('onset.wav'), 1.45, 0.6);
    const out = tmp.file('onset.mp4');
    const rec = await join({ segments: segs, audio: voice, out });
    expect(rec.audioAdvanceSamples).toBe(AAC_PRIMING);
    const src = onsetOf(voice), got = onsetOf(out);
    expect(src).toBeCloseTo(0.6, 3);
    expect(Math.abs(got - src)).toBeLessThan(0.0005);             // within 24 samples: a second encode would put it 21.3 ms late
    const { v, a } = streams(out);
    expect(Number(v[0].start_time)).toBe(0);
    expect(Number(a[0].start_time)).toBe(0);
    // one AAC encode of N samples (the encoder's 1024 priming included) is ceil(N / 1024) packets; encoding
    // per chunk adds a priming frame and a padded last frame for every extra chunk
    const N = Math.round(1.5 * 48000);
    expect(packets(out, 'a:0').length).toBe(Math.ceil(N / 1024));
    // no gap at the seam between the chunks (1.0 s): the tone is as loud there as anywhere
    const body = rms(audioSamples(out, 0.8, 0.1)), seam = rms(audioSamples(out, 0.99, 0.02));
    expect(seam).toBeGreaterThan(body * 0.8);
  });

  it('a voice and a sound are mixed into one track', async () => {
    const out = tmp.file('mix.mp4');
    await join({ segments: segs, audio: [makeTone(tmp.file('v2.wav'), 1.4), makeTone(tmp.file('s2.wav'), 0.5, 880)], out });
    const { a, vSec, aSec } = streams(out);
    expect(a).toHaveLength(1);
    expect(Math.abs(aSec - vSec)).toBeLessThanOrEqual(1 / FPS);
  });

  it('a voice longer than the picture by more than a frame is refused, not cut', async () => {
    await expect(join({ segments: segs, audio: makeTone(tmp.file('long.wav'), 1.6), out: tmp.file('long.mp4') })).rejects.toThrow(/longer than the picture/);
  });
});
