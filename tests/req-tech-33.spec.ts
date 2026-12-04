// REQ-TECH-33: a frame depends only on its time; a film for which this is not true fails the render.
// RTM: a frame drawn first by a fresh browser equals the same frame drawn mid-run; a deliberately
// history-dependent fixture film fails the render.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { render } from '../worker/index.mjs';
import { SAMPLE, fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech33');
afterAll(() => tmp.remove());

describe('REQ-TECH-33 a frame depends only on its time', () => {
  it('the sample film\'s sampled frames, drawn mid-run and by a fresh browser, are identical', async () => {
    // frames 60 to 89 run into the fast move with motion blur (from 2.45 s), the heaviest part of the sample
    const rec = await render({ film: SAMPLE, first: 60, count: 30, scale: 0.25, out: tmp.file('s.mp4'), timeCheckFrames: 3 });
    expect(rec.timeCheck.length).toBe(3);
    for (const c of rec.timeCheck) expect(c).toMatchObject({ differing: 0 });
    expect(rec.timeCheck.map((c: any) => c.frame)).toContain(89);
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

  it('the check cannot be switched off by asking for zero sampled frames', async () => {
    await expect(render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('z.mp4'), timeCheckFrames: 0 })).rejects.toThrow(/timeCheckFrames/);
  });
});
