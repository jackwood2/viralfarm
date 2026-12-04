// Verifier phase 2 (2026-12-04): decision 42 measured (REQ-TECH-31, 35). A voice made of 2 ms clicks at known
// times is joined onto a 1.5 s film; where each click lands, as ffmpeg decodes the file (the decoder most upload
// pipelines and Chrome use), is asserted as built. Apple's decoder (afconvert, macOS only) is reported, not asserted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { render, join } from '../worker/index.mjs';
import { tempDir, SAMPLE } from './helpers/worker-media';

const tmp = tempDir('rv2-audio');
afterAll(() => tmp.remove());
const SR = 48000, CLICKS = [0, 5, 10, 15, 20, 25, 30, 50, 100, 500, 1000];
const out = tmp.file('final.mp4');

/** Onsets (ms, 0.1 ms steps) of runs louder than 0.2, separated by more than 1 ms of quiet. */
function onsets(x: Float32Array, sr: number) {
  const found: number[] = []; let last = -1e9;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.2) { if (i - last > sr / 1000) found.push(Math.round((i / sr) * 10000) / 10); last = i; }
  return found;
}

beforeAll(async () => {
  const N = Math.round(1.48 * SR), b = Buffer.alloc(44 + N * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + N * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(N * 2, 40);
  for (const ms of CLICKS) { const s0 = Math.round((ms / 1000) * SR); for (let i = 0; i < 96; i++) b.writeInt16LE(Math.round(0.8 * 32767 * Math.sin((2 * Math.PI * 1000 * i) / SR)), 44 + (s0 + i) * 2); }
  fs.writeFileSync(tmp.file('clicks.wav'), b);
  const segs = [0, 15, 30].map((f) => tmp.file(`s${f}.mp4`));
  await Promise.all([0, 15, 30].map((first, i) => render({ film: SAMPLE, first, count: 15, scale: 0.25, fps: 30, out: segs[i] })));
  await join({ segments: segs, audio: tmp.file('clicks.wav'), out });
}, 300_000);

describe('render-verify2: what the listener gets (decision 42)', () => {
  it('as built, decoded by ffmpeg: every click from 25 ms on is exactly on time; the clicks in the first 21.3 ms (1,024 samples) are gone', () => {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-map', '0:a', '-ac', '1', '-f', 'f32le', '-']);
    const got = onsets(new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4), SR);
    console.log(`ffmpeg: clicks at ${CLICKS.join(', ')} ms heard at ${got.join(', ')} ms`);
    expect(got[0]).toBeCloseTo(21.3, 1);                                // the 20 ms click's tail, cut at the 1,024th sample
    expect(got.slice(1)).toEqual([25, 30, 50, 100, 500, 1000]);
  });

  it('reported: Apple\'s decoder (afconvert) on the same file', () => {
    const r = spawnSync('afconvert', ['-f', 'WAVE', '-d', 'LEF32@48000', '-c', '1', out, tmp.file('apple.wav')], { encoding: 'utf8' });
    if (r.status !== 0 || r.error) { console.log('afconvert not available: not measured'); return; }
    const b = fs.readFileSync(tmp.file('apple.wav'));
    let off = 12, start = -1, len = 0;
    while (off < b.length) { const id = b.toString('ascii', off, off + 4), sz = b.readUInt32LE(off + 4); if (id === 'data') { start = off + 8; len = sz; break; } off += 8 + sz; }
    const x = new Float32Array(b.buffer.slice(b.byteOffset + start, b.byteOffset + start + len));
    console.log(`Apple: clicks at ${CLICKS.join(', ')} ms heard at ${onsets(x, SR).join(', ')} ms (no edit list: it assumes 2,112 samples of priming and drops them)`);
  });
});
