// Helpers for the render tool's tests (lib/render: tests/render-tool.spec.ts, tests/render-tool-e2e.spec.ts).
//
//   FakeClock            a monotonic clock a test moves by hand (the block clock's `Clock`)
//   fakeProcess          a render process that "runs" for a set time on a FakeClock and hands back a prepared video
//   toneWav              a real, audible voice stand-in: a sine tone (not clipped, not silent)
//   sampleVoice          the engine's sample film's narration, and an ElevenLabs alignment whose words are exactly
//                        the sample's own words.json, so the sample's shots fall on its beats
//   makeVideo            small prepared MP4s made with ffmpeg (bars, a still stretch, silence, a wrong size, ...)
//   render containers    every job container these tests start carries RENDER_TEST_PREFIX and is removed after
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Clock, Rendered, RenderJob, RunningRender } from '../../lib/render';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// ---------------------------------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------------------------------

export class FakeClock implements Clock {
  t = 1_000;
  private waits: { at: number; resolve: () => void }[] = [];
  now() { return this.t; }
  sleep(ms: number) {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    const w = { at: this.t + Math.max(0, ms), resolve };
    if (w.at <= this.t) resolve(); else this.waits.push(w);
    return { promise, cancel: () => { this.waits = this.waits.filter((x) => x !== w); } };
  }
  /** Moves the clock on by `ms`, step by step, letting promises settle at each due wait. */
  async advance(ms: number, stepMs = 50): Promise<void> {
    const end = this.t + ms;
    while (this.t < end) {
      this.t = Math.min(end, this.t + stepMs);
      for (const w of this.waits.filter((x) => x.at <= this.t)) { this.waits = this.waits.filter((x) => x !== w); w.resolve(); }
      await settle();
    }
  }
}

/** Lets pending promise callbacks (and a database round trip's worth of I/O) run. */
export const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ---------------------------------------------------------------------------------------------------
// A fake render process
// ---------------------------------------------------------------------------------------------------

export interface FakeProcessLog { started: number; stoppedAt: number | null; endedAt: number | null }

/**
 * A render process that ends `runMs` of fake-clock time after it starts, handing back `result(job)`. Stopping it
 * rejects `done` at once.
 */
export function fakeProcess(clock: FakeClock, runMs: number, result: (job: RenderJob) => Rendered, log: FakeProcessLog[] = []) {
  return (job: RenderJob): RunningRender<Rendered> => {
    const entry: FakeProcessLog = { started: clock.now(), stoppedAt: null, endedAt: null };
    log.push(entry);
    let reject!: (e: unknown) => void;
    const w = clock.sleep(runMs);
    const done = new Promise<Rendered>((res, rej) => {
      reject = rej;
      void w.promise.then(() => { entry.endedAt = clock.now(); res(result(job)); });
    });
    return { done, stop: async () => { w.cancel(); entry.stoppedAt = clock.now(); reject(new Error('stopped')); } };
  };
}

// ---------------------------------------------------------------------------------------------------
// Sound and the sample's voice
// ---------------------------------------------------------------------------------------------------

/** A 16-bit mono PCM WAV: a `freq` Hz sine at `amp` of full scale, `seconds` long. */
export function toneWav(seconds: number, { rate = 48_000, freq = 220, amp = 0.3 } = {}): Buffer {
  const n = Math.round(seconds * rate), data = n * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(data, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * 32767 * Math.sin((2 * Math.PI * freq * i) / rate)), 44 + 2 * i);
  return b;
}

export interface Word { w: string; s: number; e: number }
export const SAMPLE_FILM = path.join(ROOT, 'engine', 'films', 'sample', 'film.js');
export const sampleWords = (): Word[] => JSON.parse(fs.readFileSync(path.join(ROOT, 'engine', 'films', 'sample', 'words.json'), 'utf8'));
export const sampleText = (): string => sampleWords().map((w) => w.w).join(' ');
/** The sample's beats: its three shots and the first word of each (engine/films/sample/film.js). */
export const SAMPLE_BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 8 }, { shot: 'land', word: 15 }];

/** An ElevenLabs `alignment` for `sampleText()` whose words (lib/voice's groupWords) are exactly the sample's words.json. */
export function sampleAlignment() {
  const words = sampleWords();
  const characters: string[] = [], start: number[] = [], end: number[] = [];
  words.forEach((w, k) => {
    const chars = [...w.w], step = (w.e - w.s) / chars.length;
    chars.forEach((c, i) => { characters.push(c); start.push(+(w.s + i * step).toFixed(4)); end.push(+(i === chars.length - 1 ? w.e : w.s + (i + 1) * step).toFixed(4)); });
    if (k < words.length - 1) { characters.push(' '); start.push(w.e); end.push(words[k + 1].s); }
  });
  return { characters, character_start_times_seconds: start, character_end_times_seconds: end };
}

/** The whole ElevenLabs answer for the sample's narration: an audible tone of `seconds` and the alignment above. */
export function sampleVoiceAnswer(seconds = 6.6): string {
  const alignment = sampleAlignment();
  return JSON.stringify({ audio_base64: toneWav(seconds).toString('base64'), alignment, normalized_alignment: alignment });
}

// ---------------------------------------------------------------------------------------------------
// Prepared videos
// ---------------------------------------------------------------------------------------------------

export type VideoKind = 'good' | 'bands' | 'still' | 'silent' | 'no_audio' | 'small' | 'clipped' | 'garbage';

/**
 * A small MP4 of `seconds` at `fps`, `w` x `h`, made with ffmpeg from a moving test picture:
 *   good      moving picture, a tone
 *   bands     black bars over the top and bottom eighth, the rest moving
 *   still     the picture frozen from 1 s to the end
 *   silent    a silent sound track;  no_audio: no sound track at all;  clipped: a square wave at full scale
 *   small     made at half the size asked;  garbage: not a video at all
 */
export function makeVideo(file: string, kind: VideoKind, o: { w?: number; h?: number; fps?: number; seconds?: number } = {}): string {
  const w = o.w ?? 540, h = o.h ?? 960, fps = o.fps ?? 15, sec = o.seconds ?? 3;
  if (kind === 'garbage') { fs.writeFileSync(file, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4000, 7)])); return file; }
  const vw = kind === 'small' ? w / 2 : w, vh = kind === 'small' ? h / 2 : h;
  let vf = `testsrc2=size=${vw}x${vh}:rate=${fps}:duration=${sec}`;
  if (kind === 'bands') vf += `,drawbox=x=0:y=0:w=iw:h=ih/8:color=black:t=fill,drawbox=x=0:y=ih*7/8:w=iw:h=ih/8:color=black:t=fill`;
  if (kind === 'still') vf += `,select='lte(t\\,1)+eq(n\\,${fps})',setpts=N/${fps}/TB,tpad=stop_mode=clone:stop_duration=${sec}`;
  const audio = kind === 'silent' ? ['-f', 'lavfi', '-i', `anullsrc=r=48000:cl=mono`]
    : kind === 'clipped' ? ['-f', 'lavfi', '-i', `aevalsrc='if(gt(sin(2*PI*220*t)\\,0)\\,1\\,-1)':s=48000`]
      : kind === 'no_audio' ? [] : ['-f', 'lavfi', '-i', `sine=frequency=220:sample_rate=48000`];
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', vf, ...audio, '-t', String(sec), '-frames:v', String(Math.round(sec * fps)),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(fps), ...(audio.length ? ['-c:a', 'aac', '-shortest'] : []), file]);
  return file;
}

// ---------------------------------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------------------------------

/** Every job container the render tests start carries this prefix (JOB_CONTAINER_PREFIX). */
export const RENDER_TEST_PREFIX = 'vf-test-render-';
export const TEST_IMAGE = process.env.WORKER_TEST_IMAGE || 'viralfarm-worker:test';

export function dockerSkipReason(): string | null {
  const v = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 30_000 });
  if (v.status !== 0 || !v.stdout.trim()) return 'no Docker daemon answers';
  const i = spawnSync('docker', ['image', 'inspect', TEST_IMAGE, '--format', '{{.Id}}'], { encoding: 'utf8', timeout: 30_000 });
  if (i.status !== 0) return `the worker image ${TEST_IMAGE} is not built (worker/README.md)`;
  return null;
}

export function removeRenderContainers(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${RENDER_TEST_PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 30_000 });
  const names = r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(RENDER_TEST_PREFIX));
  if (names.length) spawnSync('docker', ['rm', '-f', '-v', ...names], { timeout: 120_000 });
  return names;
}

/** True if this machine has an NVIDIA graphics card and the system Chrome (the local-gpu mode's needs). */
export function gpuPresent(): boolean {
  const n = spawnSync('nvidia-smi', ['-L'], { encoding: 'utf8', timeout: 20_000 });
  const c = spawnSync('google-chrome', ['--version'], { encoding: 'utf8', timeout: 20_000 });
  return n.status === 0 && /GPU \d/.test(n.stdout) && c.status === 0;
}
