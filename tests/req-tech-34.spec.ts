// REQ-TECH-34: a film may be rendered in several chunks, by one worker or many; the joined result has the
// same frames, in the same order and number, as the film rendered in one piece; segments are joined
// without being encoded again.
// RTM: the sample film rendered in three chunks and joined has the same frame count and the same decoded
// frames as the film rendered in one piece.
// Drawn at the draft size and rate (REQ-TECH-39) to keep the test short; the encoder settings are the same.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, join, plan, filmInfo, filmFrames, config } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone, frameHashes, pictTypes } from './helpers/worker-media';

const tmp = tempDir('tech34');
afterAll(() => tmp.remove());

const { DRAFT_SCALE: scale, DRAFT_FPS: fps } = config();
let frames = 0;
let chunks: { first: number; count: number }[] = [];
let segs: string[] = [];
let whole = '';
const voice = tmp.file('voice.wav');

beforeAll(async () => {
  const info = await filmInfo({ film: SAMPLE });
  frames = filmFrames(info.end, fps);
  chunks = plan({ frames, chunkFrames: Math.ceil(frames / 3 / fps) * fps, fps });
  makeTone(voice, frames / fps - 0.3);
  // the three chunks in three browsers at once, and the one piece in a fourth
  segs = chunks.map((c, i) => tmp.file(`seg_${i}.mp4`));
  whole = tmp.file('whole.mp4');
  await Promise.all([
    ...chunks.map((c, i) => render({ film: SAMPLE, ...c, scale, fps, out: segs[i] })),
    render({ film: SAMPLE, first: 0, count: frames, scale, fps, out: whole }),
  ]);
}, 600_000);

describe('REQ-TECH-34 chunks joined equal the film rendered in one piece', () => {
  it('plan splits the film into contiguous chunks that start on keyframe boundaries', () => {
    expect(chunks).toHaveLength(3);
    expect(chunks[0].first).toBe(0);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i].first).toBe(chunks[i - 1].first + chunks[i - 1].count);
    expect(chunks.reduce((a, c) => a + c.count, 0)).toBe(frames);
    expect(() => plan({ frames: 100, chunkFrames: 7, fps: 30 })).toThrow(/multiple/);
  });

  it('three chunks joined decode to exactly the frames of the one-piece render', async () => {
    const out = tmp.file('joined.mp4');
    const rec = await join({ segments: segs, audio: voice, out });
    expect(rec.frames).toBe(frames);
    const a = frameHashes(out), b = frameHashes(whole);
    expect(a.length).toBe(frames);
    expect(b.length).toBe(frames);
    const differing = a.map((h, i) => (h === b[i] ? -1 : i)).filter((i) => i >= 0);
    expect(differing).toEqual([]);
    // every chunk starts on a keyframe in the joined file
    const types = pictTypes(out);
    for (const c of chunks) expect(types[c.first]).toBe('I');
  });

  it('the join copies the segments\' coded pictures without encoding them again', async () => {
    const out = tmp.file('joined2.mp4');
    await join({ segments: segs, audio: voice, out });
    const joined = frameHashes(out, { copy: true });
    const parts = segs.flatMap((s) => frameHashes(s, { copy: true }));
    expect(joined).toEqual(parts);
  });

  it('refuses chunks that do not start on the keyframe grid, or are not the sizes plan() makes', async () => {
    const a = tmp.file('off_a.mp4'), b = tmp.file('off_b.mp4');
    await render({ film: SAMPLE, first: 0, count: 10, scale, fps, out: a });
    await render({ film: SAMPLE, first: 10, count: 20, scale, fps, out: b });
    await expect(join({ segments: [a, b], audio: voice, out: tmp.file('off.mp4') })).rejects.toThrow(/not on the keyframe grid/);
    // on the grid and contiguous, but not plan()'s sizes: 15 frames, then 30, then 15
    const u = [[0, 15], [15, 30], [45, 15]].map(([first, count]) => ({ first, count, out: tmp.file(`uneven_${first}.mp4`) }));
    await Promise.all(u.map((x) => render({ film: SAMPLE, first: x.first, count: x.count, scale, fps, out: x.out })));
    await expect(join({ segments: u.map((x) => x.out), audio: voice, out: tmp.file('uneven.mp4') })).rejects.toThrow(/not the sizes plan\(\) makes/);
    expect(fs.existsSync(tmp.file('off.mp4'))).toBe(false);
  });

  it('refuses segments that leave a gap or overlap', async () => {
    await expect(join({ segments: [segs[0], segs[2]], audio: voice, out: tmp.file('gap.mp4') })).rejects.toThrow(/not contiguous|gap/);
    await expect(join({ segments: [segs[0], segs[0], segs[1]], audio: voice, out: tmp.file('dup.mp4') })).rejects.toThrow(/not contiguous|overlap/);
  });
});
