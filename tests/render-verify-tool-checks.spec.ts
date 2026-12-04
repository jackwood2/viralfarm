// Verifier's attacks on lib/render's checks (REQ-PROD-71): files with known defects, made here with ffmpeg, against
// technicalFaults (refuses) and videoReports (reports). No Docker, no database.
//
// The row: "A video is refused only for what no creator wants: a file that does not play, the wrong size or length,
// no sound, or frames that do not depend on time alone. ... What could be meant by the creator is measured and told to
// the agent, with where and how much."
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { expected, technicalFaults, videoReports, workerConfig, FfmpegFrameViewer, type DriverResult } from '../lib/render';
import type { ProbeResult } from '../lib/pipeline/probe';
import { makeVideo } from './helpers/render-fixtures';

const ENV: Record<string, string> = { RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '300', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15' };
const want = (o: Partial<Parameters<typeof expected>[0]> = {}) => expected({ scale: 0.5, fps: 15, filmEnd: 3, minSeconds: 1, maxSeconds: 90, ...o });
const ff = (...a: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
const faultsOf = async (file: string, w = want()) => (await technicalFaults(file, w)).faults.map((x) => x.check);

let dir: string;
const m: Record<string, string> = {};
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rvt-checks-'));
  m.good = makeVideo(path.join(dir, 'good.mp4'), 'good');
  // the same good video with its index first (faststart), so a cut-off copy still opens
  m.fast = path.join(dir, 'fast.mp4'); ff('-i', m.good, '-c', 'copy', '-movflags', '+faststart', m.fast);
  const bytes = fs.readFileSync(m.fast);
  m.truncatedFast = path.join(dir, 'truncated-fast.mp4'); fs.writeFileSync(m.truncatedFast, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  const plain = fs.readFileSync(m.good);
  m.truncatedPlain = path.join(dir, 'truncated-plain.mp4'); fs.writeFileSync(m.truncatedPlain, plain.subarray(0, Math.floor(plain.length * 0.6)));
  // bytes flipped in the middle of the picture data
  const bad = Buffer.from(bytes); const at = bad.indexOf(Buffer.from('mdat')) + 4 + Math.floor((bad.length - bad.indexOf(Buffer.from('mdat'))) / 2);
  for (let i = 0; i < 4096; i++) bad[at + i] ^= 0x5a;
  m.corrupt = path.join(dir, 'corrupt.mp4'); fs.writeFileSync(m.corrupt, bad);
  m.fps30 = makeVideo(path.join(dir, 'fps30.mp4'), 'good', { fps: 30 });
  m.oneShort = path.join(dir, 'one-short.mp4'); ff('-i', m.good, '-frames:v', '44', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'copy', m.oneShort);
  // 3 s of picture, 6 s of sound: a player shows the last frame for 3 more seconds
  m.longAudio = path.join(dir, 'long-audio.mp4');
  const picture = path.join(dir, 'picture-only.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=15:duration=3', '-frames:v', '45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', picture);
  ff('-i', picture, '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=6', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', m.longAudio);
  // creative ones: all black, a still picture throughout, bars at the sides, sound only in the first half second
  m.black = path.join(dir, 'black.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=black:size=540x960:rate=15:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-t', '3', '-frames:v', '45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', m.black);
  m.pillar = path.join(dir, 'pillar.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=15:duration=3,drawbox=x=0:y=0:w=iw/6:h=ih:color=black:t=fill,drawbox=x=iw*5/6:y=0:w=iw/6:h=ih:color=black:t=fill', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-t', '3', '-frames:v', '45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', m.pillar);
  m.stillMid = path.join(dir, 'still-mid.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=15:duration=4,loop=loop=14:size=1:start=15,setpts=N/15/TB', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-t', '3', '-frames:v', '45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', m.stillMid);
  m.briefSound = path.join(dir, 'brief-sound.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=15:duration=3', '-f', 'lavfi', '-i', "aevalsrc='if(lt(t\\,0.5)\\,0.3*sin(2*PI*220*t)\\,0)':s=48000:d=3", '-frames:v', '45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', m.briefSound);
});
afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

describe('technical faults refuse what no creator wants', () => {
  it('a file cut off part way does not play: refused (index first or last)', async () => {
    expect(await faultsOf(m.good)).toEqual([]);
    expect(await faultsOf(m.fast)).toEqual([]);
    expect(await faultsOf(m.truncatedPlain)).toContain('does_not_play');
    const f = await faultsOf(m.truncatedFast);
    expect(f.length, f.join(',')).toBeGreaterThan(0);
  });

  it('picture data damaged in the middle: refused', async () => {
    const f = await faultsOf(m.corrupt);
    expect(f.length, f.join(',')).toBeGreaterThan(0);
  });

  it('the wrong frame rate, and one frame short: wrong_length', async () => {
    expect(await faultsOf(m.fps30)).toContain('wrong_length');
    expect(await faultsOf(m.oneShort)).toEqual(['wrong_length']);
  });

  it('RISK: sound running 3 s past the picture (a 6 s file for a 3 s film) passes technicalFaults (it checks the frame count, not the file\'s length); only the worker\'s join (RenderError audio, mapped to wrong_length) stops it earlier', async () => {
    const tf = await technicalFaults(m.longAudio, want());
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', m.longAudio]).toString());
    expect(dur).toBeGreaterThan(5.5);
    expect(tf.faults.map((x) => x.check), `a ${dur} s file for a 3 s film`).not.toContain('wrong_length');
  });
});

describe('what a creator may mean is reported, with where and how much, and never refused', () => {
  const RECORD = { film: '/x/film/film.js', filmHash: 'h'.repeat(64), frames: 45, fps: 15, width: 540, height: 960, seconds: 3, renderer: 'fake', browser: 'fake', mode: 'swiftshader', image: 'fake', sha256: '' };
  const driver = { ok: true, sync: { ok: true, fps: 15, toleranceMs: 100, beats: [], failures: [], cuts: [] }, record: RECORD, draftChecks: [] } as Extract<DriverResult, { ok: true }>;
  const probe: ProbeResult = { film: '/x/film/film.js', end: 3, scale: 0.5, frame: { width: 540, height: 960 }, renderer: 'fake', filmHash: null, samples: [] };
  const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
  const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];
  const reportsOf = async (file: string) => {
    const tf = await technicalFaults(file, want());
    expect(tf.faults, file).toEqual([]);
    return videoReports({ file, facts: tf.facts!, audio: tf.audio, probe, driver, beats: BEATS, words: WORDS, maxStillSeconds: 0.5, kind: 'draft', scale: 0.5, worker: workerConfig(ENV) });
  };

  it('an all-black picture: not refused, reported as blank', async () => {
    const r = await reportsOf(m.black);
    expect(r.map((x) => x.check)).toContain('blank');
  });

  it('bars at the left and right: not refused, reported as bands', async () => {
    const r = await reportsOf(m.pillar);
    expect(r.map((x) => x.check), JSON.stringify(r)).toContain('bands');
  });

  it('a still second in the middle: reported as still, from about 1 s to about 2 s', async () => {
    const r = await reportsOf(m.stillMid);
    const s = r.find((x) => x.check === 'still');
    expect(s, JSON.stringify(r)).toBeTruthy();
    expect(s!.from!).toBeGreaterThan(0.8); expect(s!.from!).toBeLessThan(1.2);
    expect(s!.to!).toBeGreaterThan(1.8); expect(s!.to!).toBeLessThan(2.3);
  });

  it('RISK: sound only in the first half second of a 3 s video passes as sound (no refusal, no report): "no sound" is judged on the whole track\'s level', async () => {
    const r = await reportsOf(m.briefSound);
    expect(r.map((x) => x.check)).not.toContain('no_sound');
  });
});

describe('look_at_frames: limits', () => {
  const v = () => new FfmpegFrameViewer({ maxFrames: 3 });
  const sig = () => new AbortController().signal;
  it('negative, NaN and infinite times are refused; a huge time gives the last frame; zero times or too many are refused', async () => {
    for (const s of [[-1], [Number.NaN], [Number.POSITIVE_INFINITY]]) await expect(v().frames({ videoPath: m.good, seconds: s, signal: sig() })).rejects.toThrow(/seconds from the start/);
    await expect(v().frames({ videoPath: m.good, seconds: [], signal: sig() })).rejects.toThrow(/at least one/);
    await expect(v().frames({ videoPath: m.good, seconds: [0, 1, 2, 3], signal: sig() })).rejects.toThrow(/at most 3/);
    const r = await v().frames({ videoPath: m.good, seconds: [1e300, Number.MAX_VALUE, 2.9999999], signal: sig() });
    expect(r.frames.map((f) => f.seconds)).toEqual([2.933, 2.933, 2.933]);
  });

  it('a path that is a link is refused; a file that is not a video is an error', async () => {
    const link = path.join(dir, 'link.mp4');
    fs.symlinkSync(m.good, link);
    await expect(v().frames({ videoPath: link, seconds: [0], signal: sig() })).rejects.toThrow(/not a file/);
    const txt = path.join(dir, 'not-video.mp4'); fs.writeFileSync(txt, 'hello');
    await expect(v().frames({ videoPath: txt, seconds: [0], signal: sig() })).rejects.toThrow();
  });
});
