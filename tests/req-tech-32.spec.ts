// REQ-TECH-32: the render step is a command. Given a film, a first frame, a frame count, a scale and a
// frame rate, it writes one video segment holding exactly that many frames, drawing frame n at n / fps.
// RTM: rendering frames 10 to 24 of the sample film yields a segment of exactly 15 frames whose first frame
// equals a still drawn at time 10 / frame rate.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { render, readRecord, encodeFrames } from '../worker/index.mjs';
import { openPage, still } from '../engine/tools/page.mjs';
import { SAMPLE, tempDir, frameHashes, probeJson, pictTypes, repoRoot } from './helpers/worker-media';

const tmp = tempDir('tech32');
afterAll(() => tmp.remove());

describe('REQ-TECH-32 the render command', () => {
  it('frames 10 to 24 of the sample give a segment of exactly 15 frames, the first one drawn at 10 / 30 s', async () => {
    const out = tmp.file('seg_10.mp4');
    const rec = await render({ film: SAMPLE, first: 10, count: 15, scale: 1, fps: 30, out });
    expect(rec.first).toBe(10);
    expect(rec.count).toBe(15);
    expect(rec.fps).toBe(30);
    expect([rec.width, rec.height]).toEqual([1080, 1920]);
    expect(readRecord(out)).toEqual(rec);

    const v = probeJson(out).streams.filter((s: any) => s.codec_type === 'video');
    expect(v).toHaveLength(1);
    expect(Number(v[0].nb_read_frames)).toBe(15);
    expect(pictTypes(out)[0]).toBe('I');

    // A still of t = 10/30 drawn by a fresh page, put through the same encoder alone: the encoder settings
    // make a keyframe depend only on its own picture, so the decoded pictures must be bit-identical.
    const p = await openPage({ film: SAMPLE });
    const png = tmp.file('still_10.png');
    try {
      await p.page.evaluate((t) => (window as any).renderAt({ t }), 10 / 30);
      fs.writeFileSync(png, await still(p.page));
    } finally {
      await p.close();
    }
    const ref = tmp.file('still_10.mp4');
    await encodeFrames({ pattern: png, first: 0, count: 1, fps: 30, scale: 1, out: ref, single: true });
    expect(frameHashes(out, { frames: 1 })[0]).toBe(frameHashes(ref)[0]);
    // and it is not the neighbouring frame's picture
    expect(frameHashes(out)[1]).not.toBe(frameHashes(ref)[0]);
  });

  it('a scale and a frame rate change the segment\'s size and rate; the command line prints the record', () => {
    const out = tmp.file('cli_seg.mp4');
    const r = spawnSync(process.execPath, ['worker/render.mjs', '--film', SAMPLE, '--first', '3', '--count', '4', '--scale', '0.25', '--fps', '15', '--out', out], { cwd: repoRoot, encoding: 'utf8', timeout: 110_000 });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const rec = JSON.parse(r.stdout);
    expect(rec).toMatchObject({ first: 3, count: 4, fps: 15, scale: 0.25, width: 270, height: 480 });
    expect(fs.existsSync(out)).toBe(true);
    const v = probeJson(out).streams[0];
    expect([v.width, v.height, v.r_frame_rate, Number(v.nb_read_frames)]).toEqual([270, 480, '15/1', 4]);
  });

  it('refuses a count or first frame that is not a whole number, and frames past the film\'s end', async () => {
    await expect(render({ film: SAMPLE, first: 0, count: 0, out: tmp.file('x.mp4') })).rejects.toThrow(/count/);
    await expect(render({ film: SAMPLE, first: 1.5, count: 2, out: tmp.file('x.mp4') })).rejects.toThrow(/first/);
    await expect(render({ film: SAMPLE, first: 209, count: 3, scale: 0.25, out: tmp.file('x.mp4') })).rejects.toThrow(/past the film's end/);
    expect(fs.existsSync(tmp.file('x.mp4'))).toBe(false);
  });
});
