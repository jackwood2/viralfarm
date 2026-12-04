// REQ-TECH-33: a frame depends only on its time; a film for which this is not true fails the render.
// RTM: a frame drawn first by a fresh browser equals the same frame drawn mid-run; a deliberately
// history-dependent fixture film fails the render.
// A render draws again, fresh, every keyframe-grid frame inside its range (where any chunk could start), the
// frame just after its range (where the next chunk starts) and sampled frames, and compares each with the run.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, checkedFrames } from '../worker/index.mjs';
import { SAMPLE, fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech33');
afterAll(() => tmp.remove());

describe('REQ-TECH-33 a frame depends only on its time', () => {
  it('which frames are checked: every keyframe-grid frame after the first, the next chunk\'s first frame, and samples', () => {
    expect(checkedFrames(60, 30, 1, 15, 210)).toEqual({ frames: [90, 89, 75], tail: 90 });
    expect(checkedFrames(0, 60, 2, 15, 60)).toEqual({ frames: [59, 45, 30, 29, 15], tail: null });
    expect(checkedFrames(45, 1, 1, 15, 46)).toEqual({ frames: [], tail: null });
  });

  it('the sample film\'s checked frames, drawn mid-run and by a fresh page, are identical', async () => {
    // frames 60 to 89 run into the fast move with motion blur (from 2.45 s), the heaviest part of the sample
    const rec = await render({ film: SAMPLE, first: 60, count: 30, scale: 0.25, out: tmp.file('s.mp4'), timeCheckFrames: 3 });
    expect(rec.timeCheck.map((c: any) => c.frame)).toEqual([90, 89, 79, 75, 69]);
    for (const c of rec.timeCheck) expect(c.differing).toBe(0);
    expect(rec.tail!.frame).toBe(90);
    expect(rec.head.frame).toBe(60);
  });

  it('a history-dependent film fails the render, naming the frame and how many pixels differ', async () => {
    const out = tmp.file('h.mp4');
    const err = await render({ film: fixtureFilm('history-dependent'), first: 0, count: 8, scale: 0.25, out }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('time-dependence');
    expect(err.message).toMatch(/frame \d+ .*differs .* in \d+ pixels/);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(out + '.json')).toBe(false);
  });

  it('a film whose history shows only at a chunk boundary fails, in one piece (at the grid frame) and as the chunk before it (at its tail)', async () => {
    const film = fixtureFilm('history-at-boundary');
    const whole: any = await render({ film, first: 0, count: 60, scale: 0.25, out: tmp.file('b_whole.mp4') }).catch((e: any) => e);
    expect(whole.code).toBe('time-dependence');
    expect(whole.message).toMatch(/^frame 30 .* in \d+ pixels.*a chunk starting here/);
    const before: any = await render({ film, first: 0, count: 30, scale: 0.25, out: tmp.file('b_a.mp4') }).catch((e: any) => e);
    expect(before.code).toBe('time-dependence');
    expect(before.message).toMatch(/^frame 30 .*the next chunk would start with a different picture/);
  });

  it('the check cannot be switched off by asking for zero sampled frames', async () => {
    await expect(render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('z.mp4'), timeCheckFrames: 0 })).rejects.toThrow(/timeCheckFrames/);
  });
});
