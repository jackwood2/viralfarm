// Render Verifier (2026-12-04): join() given bad segments and odd audio (REQ-TECH-34, 35, 36).
// Some tests FAIL on purpose; each states the fault.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { render, join, readRecord } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone, frameHashes, probeJson } from './helpers/worker-media';

const tmp = tempDir('rv-join');
afterAll(() => tmp.remove());
const A = tmp.file('a.mp4'), B = tmp.file('b.mp4'), C = tmp.file('c.mp4'), Bhalf = tmp.file('b_half.mp4'), D = tmp.file('d.mp4');
const B15 = tmp.file('b15.mp4');
let voice = '';

beforeAll(async () => {
  await Promise.all([
    render({ film: SAMPLE, first: 0, count: 15, scale: 0.25, out: A }),
    render({ film: SAMPLE, first: 15, count: 15, scale: 0.25, out: B }),
    render({ film: SAMPLE, first: 30, count: 15, scale: 0.25, out: C }),
    render({ film: SAMPLE, first: 15, count: 15, scale: 0.5, out: Bhalf }),
    render({ film: SAMPLE, first: 60, count: 15, scale: 0.25, out: D }),
    render({ film: SAMPLE, first: 15, count: 15, scale: 0.25, fps: 15, out: B15 }),
  ]);
  voice = makeTone(tmp.file('v.wav'), 1.4);
}, 600_000);

const copyWithRecord = (file: string, recordOf: string, name: string) => {
  const f = tmp.file(name);
  fs.copyFileSync(file, f);
  fs.writeFileSync(f + '.json', JSON.stringify(readRecord(recordOf)));
  return f;
};

describe('render-verify: join given bad input', () => {
  it('coverage: a missing middle segment, a duplicate, a different size, a different frame rate, and no audio are refused', async () => {
    await expect(join({ segments: [A, C], audio: voice, out: tmp.file('x1.mp4') })).rejects.toMatchObject({ code: 'join-gap' });
    await expect(join({ segments: [A, B, B, C], audio: voice, out: tmp.file('x2.mp4') })).rejects.toMatchObject({ code: 'join-gap' });
    await expect(join({ segments: [A, Bhalf, C], audio: voice, out: tmp.file('x3.mp4') })).rejects.toMatchObject({ code: 'join-mismatch' });
    await expect(join({ segments: [A, B15], audio: voice, out: tmp.file('x4.mp4') })).rejects.toMatchObject({ code: 'join-mismatch' });
    await expect(join({ segments: [A, B, C], audio: [], out: tmp.file('x5.mp4') })).rejects.toMatchObject({ code: 'audio' });
    for (let i = 1; i <= 5; i++) expect(fs.existsSync(tmp.file(`x${i}.mp4`))).toBe(false);
  });

  it('coverage: segments given out of order join to the same file as in order', async () => {
    await join({ segments: [A, B, C], audio: voice, out: tmp.file('in.mp4') });
    await join({ segments: [C, A, B], audio: voice, out: tmp.file('out.mp4') });
    expect(frameHashes(tmp.file('out.mp4'))).toEqual(frameHashes(tmp.file('in.mp4')));
  });

  it('coverage: audio shorter than the picture is padded with silence to the picture\'s length', async () => {
    const out = tmp.file('short.mp4');
    await join({ segments: [A, B, C], audio: makeTone(tmp.file('s.wav'), 0.3), out });
    const j = probeJson(out);
    const v = j.streams.find((s: any) => s.codec_type === 'video'), a = j.streams.find((s: any) => s.codec_type === 'audio');
    expect(Math.abs(Number(a.duration) - Number(v.duration))).toBeLessThanOrEqual(1 / 30);
  });

  it('FIXED in the fix round (was FAULT) REQ-TECH-36: a segment whose file was swapped for other frames (its record kept) is joined without complaint', async () => {
    // D holds frames 60..74; it is given B's record (frames 15..29). Same encoder, same size, same frame count.
    const swapped = copyWithRecord(D, B, 'swapped.mp4');
    const out = tmp.file('sw.mp4');
    const res: any = await join({ segments: [A, swapped, C], audio: voice, out }).catch((e: any) => e);
    console.log(`swapped segment: join ${res instanceof Error ? 'refused: ' + res.message : 'accepted'}`);
    expect(res).toBeInstanceOf(Error);
  });

  it('FIXED in the fix round (was FAULT) REQ-TECH-34/36: a segment with corrupted bytes in its pictures is joined without complaint, and the film does not decode cleanly', async () => {
    const bad = tmp.file('corrupt.mp4');
    const buf = fs.readFileSync(B);
    for (let i = Math.floor(buf.length * 0.5); i < Math.floor(buf.length * 0.5) + 400; i++) buf[i] ^= 0x5a;
    fs.writeFileSync(bad, buf);
    fs.copyFileSync(B + '.json', bad + '.json');
    const out = tmp.file('corrupt_out.mp4');
    const res: any = await join({ segments: [A, bad, C], audio: voice, out }).catch((e: any) => e);
    let decodeErrors = '';
    if (!(res instanceof Error)) {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
      decodeErrors = r.stderr;
    }
    console.log(`corrupt segment: join ${res instanceof Error ? 'refused: ' + res.message.slice(0, 160) : 'accepted'}; decoding the result printed: ${decodeErrors.split('\n').slice(0, 3).join(' | ')}`);
    expect(res).toBeInstanceOf(Error);
  });
});
