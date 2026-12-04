// Render Verifier (2026-12-04): chunk boundaries everywhere (REQ-TECH-34). The sample film's first 46 frames
// at 30 fps (keyframe interval 15), small scale. Some tests FAIL on purpose; each states the fault.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { render, join } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone, frameHashes, pictTypes } from './helpers/worker-media';

const tmp = tempDir('rv-chunks');
afterAll(() => tmp.remove());
const N = 46, scale = 0.25, fps = 30;
const whole = tmp.file('whole.mp4');
const voice = tmp.file('v.wav');
// chunks of one keyframe interval (15), a size that does not divide the film, and a last chunk of one frame
const split15 = [{ first: 0, count: 15 }, { first: 15, count: 15 }, { first: 30, count: 15 }, { first: 45, count: 1 }];
const split30 = [{ first: 0, count: 30 }, { first: 30, count: 16 }];
const seg = (tag: string, c: { first: number }) => tmp.file(`${tag}_${c.first}.mp4`);

/** Every frame's pts and duration in the video stream, from ffprobe. */
function timing(file: string) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts,dts,duration', '-of', 'csv=p=0', file]).toString();
  return out.trim().split('\n').map((l) => l.split(',').map(Number)).map(([pts, dts, duration]) => ({ pts, dts, duration }));
}

beforeAll(async () => {
  makeTone(voice, N / fps - 0.1);
  // the one piece, and both splits, rendered at once, every split in reverse order of starting
  await Promise.all([
    render({ film: SAMPLE, first: 0, count: N, scale, fps, out: whole }),
    ...[...split15].reverse().map((c) => render({ film: SAMPLE, ...c, scale, fps, out: seg('a', c) })),
    ...[...split30].reverse().map((c) => render({ film: SAMPLE, ...c, scale, fps, out: seg('b', c) })),
  ]);
}, 600_000);

describe('render-verify: chunk boundaries', () => {
  for (const [tag, split] of [['a', split15], ['b', split30]] as const) {
    it(`coverage: chunks ${split.map((c) => c.count).join('+')} (rendered concurrently, in reverse) join to the one-piece frames, with even timestamps`, async () => {
      const out = tmp.file(`joined_${tag}.mp4`);
      // given out of order on purpose; join sorts them
      const rec = await join({ segments: split.map((c) => seg(tag, c)).reverse(), audio: voice, out });
      expect(rec.frames).toBe(N);
      const a = frameHashes(out), b = frameHashes(whole);
      expect(a.length).toBe(N);
      expect(a).toEqual(b);
      const types = pictTypes(out);
      for (const c of split) expect(types[c.first]).toBe('I');
      const t = timing(out);
      expect(t.length).toBe(N);
      const step = t[0].duration;
      expect(step).toBeGreaterThan(0);
      const pts = t.map((x) => x.pts).sort((x, y) => x - y);
      for (let i = 0; i < N; i++) expect(pts[i] - pts[0]).toBe(i * step);       // no gaps, no duplicates, constant frame spacing
      // reported, not asserted: packet durations (they follow the decode-time stamps, which jump at a seam
      // before a segment with no B-frames, e.g. a one-frame last chunk; presentation times stay even)
      console.log(`${tag}: packet durations ${JSON.stringify([...new Set(t.map((x) => x.duration))])}`);
    });
  }

  it('FIXED in the fix round (was FAULT) REQ-TECH-34: join accepts chunks that do not start on the keyframe grid, and the result differs from the one-piece render', async () => {
    const c1 = { first: 0, count: 10 }, c2 = { first: 10, count: 36 };
    await render({ film: SAMPLE, ...c1, scale, fps, out: seg('c', c1) });
    await render({ film: SAMPLE, ...c2, scale, fps, out: seg('c', c2) });
    const out = tmp.file('joined_c.mp4');
    const res: any = await join({ segments: [seg('c', c1), seg('c', c2)], audio: voice, out }).catch((e: any) => e);
    if (res instanceof Error) return;                                          // refusing would be correct
    const a = frameHashes(out), b = frameHashes(whole);
    const differing = a.map((h, i) => (h === b[i] ? -1 : i)).filter((i) => i >= 0);
    console.log(`off-grid join accepted; frames differing from the one piece: ${differing.length} of ${N} (${differing.slice(0, 12).join(', ')}...)`);
    expect(differing).toEqual([]);
  }, 300_000);
});
