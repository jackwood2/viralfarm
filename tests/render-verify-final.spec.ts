// Render Verifier (2026-12-04): the final file read by independent tools (REQ-TECH-31, 35). A 1.5 s film at
// full size, 30 fps, in three chunks, joined with a voice that starts at its first sample.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { render, join, topLevelBoxes } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone } from './helpers/worker-media';

const tmp = tempDir('rv-final');
afterAll(() => tmp.remove());
const out = tmp.file('final.mp4');

beforeAll(async () => {
  const segs = [0, 15, 30].map((f) => tmp.file(`s${f}.mp4`));
  await Promise.all([0, 15, 30].map((first, i) => render({ film: SAMPLE, first, count: 15, scale: 1, fps: 30, out: segs[i] })));
  await join({ segments: segs, audio: makeTone(tmp.file('v.wav'), 1.48), out });
}, 600_000);

const probe = (args: string[]) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...args, '-of', 'json', out]).toString());

/** Decoded audio samples (mono, 48 kHz, float) between two times. */
function samples(from: number, dur: number): Float32Array {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-map', '0:a', '-ss', String(from), '-t', String(dur), '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
}
const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / Math.max(1, x.length));

describe('render-verify: the final file, read independently', () => {
  it('coverage: container, codec, profile, pixel format, frame rate, durations and start times', () => {
    const j = probe(['-count_frames', '-show_streams', '-show_format']);
    const v = j.streams.find((s: any) => s.codec_type === 'video'), a = j.streams.find((s: any) => s.codec_type === 'audio');
    console.log(`final: format ${j.format.format_name} brand ${j.format.tags.major_brand}; video ${v.codec_name} ${v.profile} ${v.width}x${v.height} ${v.pix_fmt} ${v.r_frame_rate} start ${v.start_time} dur ${v.duration} frames ${v.nb_read_frames} ${(Number(v.bit_rate) / 1e6).toFixed(1)} Mbps; audio ${a.codec_name} ${a.profile} ${a.sample_rate} ch ${a.channels} start ${a.start_time} dur ${a.duration}; format dur ${j.format.duration}`);
    expect(v).toMatchObject({ codec_name: 'h264', profile: 'High', width: 1080, height: 1920, pix_fmt: 'yuv420p', r_frame_rate: '30/1', avg_frame_rate: '30/1', nb_read_frames: '45' });
    expect(a).toMatchObject({ codec_name: 'aac', profile: 'LC', sample_rate: '48000', channels: 2 });
    expect(Number(v.start_time)).toBe(0);
    expect(Number(a.start_time)).toBe(0);
    expect(Number(v.duration)).toBeCloseTo(1.5, 6);
    expect(Math.abs(Number(a.duration) - 1.5)).toBeLessThanOrEqual(1 / 30);
  });

  it('coverage: the index is at the front, and the whole file decodes with no error or warning', () => {
    const boxes = topLevelBoxes(out).map((b: any) => b.type);
    expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
    const d = spawnSync('ffmpeg', ['-v', 'warning', '-xerror', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(d.status).toBe(0);
    expect(d.stderr).toBe('');
    // reported, not asserted: YouTube's upload advice (research note) says "No Edit Lists"
    const moov = fs.readFileSync(out).subarray(0, topLevelBoxes(out).find((b: any) => b.type === 'mdat')!.offset);
    console.log(`final: edit lists (elst boxes) in moov: ${moov.toString('latin1').split('elst').length - 1}`);
  });

  it('coverage: the voice is not delayed: sound from the first 20 ms, and no silence at the chunk seams (0.5 s, 1.0 s)', () => {
    const start = rms(samples(0, 0.02));
    const seams = [0.5, 1.0].map((t) => rms(samples(t - 0.01, 0.02)));
    const body = rms(samples(0.2, 0.2));
    console.log(`audio rms: first 20 ms ${start.toFixed(4)}, seams ${seams.map((s) => s.toFixed(4)).join(', ')}, body ${body.toFixed(4)}`);
    expect(start).toBeGreaterThan(body * 0.5);
    for (const s of seams) expect(s).toBeGreaterThan(body * 0.8);
  });
});
