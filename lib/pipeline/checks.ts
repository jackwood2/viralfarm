// The check stage's mechanical checks (REQ-TECH-56), run on the draft before any model is asked.
//
// Each check is a small function returning the failures it found (an empty list: it passes):
//   checkPicture     the picture is not blank, and it changes over time            (on the draft's frames)
//   checkFrameBands  no flat band at an edge: not letterboxed or shrunk             (on the draft's frames)
//   checkGeometry    the page's picture covers exactly the captured frame          (on the page probe)
//   checkFrozen      no stretch frozen longer than MAX_STILL_SECONDS               (on the draft's frames)
//   checkSubjects    every subject named for a beat is whole, safe and big enough while that beat is narrated
//                    (on the page probe: the engine's own thing boxes, engine/src/things.js)
//   checkHookText    the hook beat has its hook text on screen                     (on the page probe)
//   checkLength      the draft's length is the timeline's                          (on the draft file)
//   checkSound       the sound is present, not silent and not clipped              (on the draft file)
// `fillsFrame` in REQ-TECH-56 is two checks here: a picture can be shrunk or moved on the page (geometry) or
// drawn with bars inside the canvas (bands); each catches what the other cannot see.
//
// The thresholds are PLACEHOLDERS calibrated on this repository's fixture films only (tests/req-tech-56.spec.ts
// prints the measured values); they are constants below, not decisions.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Timeline } from '../agent';
import type { ProbeResult } from './probe';
import type { RenderBeat, SceneDeclaration } from './scene';
import { beatSpans } from './scene';
import type { Word } from './voice';

const run = promisify(execFile);

export type CheckName = 'blank' | 'unchanging' | 'frame' | 'frozen' | 'subject' | 'hook_text' | 'length' | 'sound';
export interface CheckFailure {
  check: CheckName;
  /** What is wrong, for the agent that fixes it (and the logs). */
  message: string;
  /** Seconds into the film, where there is one. */
  at?: number;
}

/** A frame's grey levels, row by row. */
export interface Frames {
  width: number;
  height: number;
  fps: number;
  frames: Uint8Array[];
}

// ---- thresholds (PLACEHOLDERS) ----
/** A frame whose grey levels have a standard deviation below this is one flat colour. */
export const BLANK_STD = 2.5;
/** A film whose every frame is within this mean difference of its first frame does not change. */
export const UNCHANGING_DIFF = 1.0;
/** Two frames this close (mean absolute difference of 54 x 96 grey levels) are the same picture. */
export const FROZEN_DIFF = 0.35;
/** A row or column at an edge whose grey levels, over the whole film, stay within this range is flat. */
export const BAND_RANGE = 6;
/** A flat band at an edge at least this share of the frame's width or height means bars or a shrunken picture. */
export const BAND_SHARE = 0.03;
/** Sound quieter than this (root mean square, full scale 1) over the whole track is silence: about -50 dBFS. */
export const SILENT_RMS = 0.003;
/** Samples at or above this level are at full scale. */
export const CLIP_LEVEL = 0.99;
/** More than this share of samples at full scale is clipping. */
export const CLIP_SHARE = 0.001;

/** Decodes a video's frames as grey levels at width x height (every frame, at the file's own rate). */
export async function readFrames(file: string, width: number, height: number): Promise<Frames> {
  const fps = await videoFps(file);
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-vf', `scale=${width}:${height}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 1 << 30 });
  const buf = stdout as Buffer, n = width * height, frames: Uint8Array[] = [];
  for (let i = 0; i + n <= buf.length; i += n) frames.push(new Uint8Array(buf.buffer, buf.byteOffset + i, n));
  return { width, height, fps, frames };
}

async function ffprobe(file: string, args: string[]): Promise<string> {
  const { stdout } = await run('ffprobe', ['-v', 'error', ...args, '-of', 'default=nw=1:nk=1', file]);
  return String(stdout).trim();
}

export async function videoFps(file: string): Promise<number> {
  const r = await ffprobe(file, ['-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate']);
  const [a, b] = r.split('/').map(Number);
  const fps = b ? a / b : a;
  if (!Number.isFinite(fps) || fps <= 0) throw new Error(`${file}: no video frame rate`);
  return fps;
}

const meanDiff = (a: Uint8Array, b: Uint8Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
function stdOf(a: Uint8Array): number {
  let s = 0, q = 0;
  for (const v of a) { s += v; q += v * v; }
  const m = s / a.length;
  return Math.sqrt(Math.max(0, q / a.length - m * m));
}

/** The picture is not blank and changes over time. */
export function checkPicture(f: Frames): CheckFailure[] {
  if (!f.frames.length) return [{ check: 'blank', message: 'the draft has no frames' }];
  const stds = f.frames.map(stdOf);
  if (Math.max(...stds) < BLANK_STD) {
    return [{ check: 'blank', message: `every frame is one flat colour (the most varied frame's grey levels have a spread of ${Math.max(...stds).toFixed(2)}): the film draws nothing visible` }];
  }
  const change = Math.max(...f.frames.map((x) => meanDiff(x, f.frames[0])));
  if (change < UNCHANGING_DIFF) {
    return [{ check: 'unchanging', message: `the picture never changes (the most any frame differs from the first is ${change.toFixed(2)} grey levels)` }];
  }
  return [];
}

/** Measures the flat band at each edge, in rows or columns. */
export function edgeBands(f: Frames): { top: number; bottom: number; left: number; right: number } {
  const { width: w, height: h, frames } = f;
  const flatRow = (y: number) => { let lo = 255, hi = 0; for (const fr of frames) for (let x = 0; x < w; x++) { const v = fr[y * w + x]; if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo <= BAND_RANGE; };
  const flatCol = (x: number) => { let lo = 255, hi = 0; for (const fr of frames) for (let y = 0; y < h; y++) { const v = fr[y * w + x]; if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo <= BAND_RANGE; };
  const count = (n: number, flat: (i: number) => boolean, order: (k: number) => number) => { let k = 0; while (k < n && flat(order(k))) k++; return k; };
  return {
    top: count(h, flatRow, (k) => k), bottom: count(h, flatRow, (k) => h - 1 - k),
    left: count(w, flatCol, (k) => k), right: count(w, flatCol, (k) => w - 1 - k),
  };
}

/** No flat band (bars, or the page showing where the picture should be) at any edge, for the whole film. */
export function checkFrameBands(f: Frames): CheckFailure[] {
  if (!f.frames.length) return [];
  const b = edgeBands(f), out: CheckFailure[] = [];
  for (const [side, n, size] of [['top', b.top, f.height], ['bottom', b.bottom, f.height], ['left', b.left, f.width], ['right', b.right, f.width]] as const) {
    if (n >= Math.max(2, Math.ceil(BAND_SHARE * size))) {
      out.push({ check: 'frame', message: `a flat band covers the ${side} ${Math.round((100 * n) / size)} % of the frame for the whole film: the picture does not fill the frame (letterboxed or shrunk)` });
    }
  }
  return out;
}

/** The page's picture covers exactly the frame the render captures, at every probed moment. */
export function checkGeometry(probe: ProbeResult): CheckFailure[] {
  const bad = probe.samples.find((s) => s.geometry.length);
  return bad ? [{ check: 'frame', at: bad.t, message: `the picture does not fill the frame from t = ${bad.t} s: ${bad.geometry.slice(0, 3).join('; ')}` }] : [];
}

/** No run of identical frames longer than `maxStillSeconds`. */
export function checkFrozen(f: Frames, maxStillSeconds: number): CheckFailure[] {
  let runStart = 0, worst = { from: 0, frames: 1 };
  for (let i = 1; i <= f.frames.length; i++) {
    const same = i < f.frames.length && meanDiff(f.frames[i], f.frames[i - 1]) < FROZEN_DIFF;
    if (!same) {
      if (i - runStart > worst.frames) worst = { from: runStart, frames: i - runStart };
      runStart = i;
    }
  }
  const seconds = worst.frames / f.fps;
  return seconds > maxStillSeconds + 1e-9
    ? [{ check: 'frozen', at: worst.from / f.fps, message: `the picture is frozen for ${seconds.toFixed(2)} s from t = ${(worst.from / f.fps).toFixed(2)} s, longer than the ${maxStillSeconds} s allowed (MAX_STILL_SECONDS)` }]
    : [];
}

/** Every subject named for a beat is in view, whole, inside the safe area and big enough at every probed moment of that beat. */
export function checkSubjects(probe: ProbeResult, scene: SceneDeclaration, beats: RenderBeat[], words: Word[]): CheckFailure[] {
  const spans = beatSpans(beats, words, probe.end), out: CheckFailure[] = [];
  scene.beats.forEach((beat, k) => {
    const samples = probe.samples.filter((s) => s.t >= spans[k].from - 1e-9 && s.t < spans[k].to);
    for (const name of beat.subjects) {
      const bad = samples.map((s) => ({ s, x: s.things.find((x) => x.name === name) })).find(({ x }) => !x || !x.ok);
      if (!bad) continue;
      const { s, x } = bad;
      const why = !x ? 'is not in view (not marked, hidden or out of the scene)'
        : [x.frac < 0.9 ? `only ${Math.round(x.frac * 100)} % of it is inside the frame` : '', x.safe ? '' : `its box ${JSON.stringify(x.box)} is outside the safe area`, x.big ? '' : `it is ${x.size} px, under the ${x.min} px minimum`].filter(Boolean).join('; ');
      out.push({ check: 'subject', at: s.t, message: `beat ${k + 1} ("${beat.shot}") is about "${name}", which at t = ${s.t} s ${why}` });
    }
  });
  return out;
}

/** The hook beat shows its hook text (L.hook) from its first moment and for at least half of the beat. */
export function checkHookText(probe: ProbeResult, timeline: Timeline, beats: RenderBeat[], words: Word[]): CheckFailure[] {
  const k = timeline.findIndex((b) => b.type === 'hook');
  if (k < 0) return [{ check: 'hook_text', message: 'the timeline has no hook beat' }];
  const span = beatSpans(beats, words, probe.end)[k], from = k === 0 ? 0 : span.from;
  const drawn = probe.samples.filter((s) => s.drawn && s.t >= from - 1e-9 && s.t < span.to);
  if (!drawn.length) return [{ check: 'hook_text', message: 'the hook beat was not drawn by the probe' }];
  const has = drawn.map((s) => s.letters.some((l) => l.kind === 'hook' && l.text.trim()));
  if (!has[0] || has.filter(Boolean).length * 2 < has.length) {
    return [{ check: 'hook_text', at: drawn[has.indexOf(false)]?.t, message: `the hook beat has no hook text on screen ${has[0] ? `for ${has.filter((x) => !x).length} of its ${has.length} moments` : 'at its start'}: call L.hook([...]) during the hook's shot` }];
  }
  return [];
}

/** The draft's video length, in seconds, from its frame count and rate. */
export async function draftSeconds(file: string): Promise<{ seconds: number; frames: number; fps: number }> {
  const fps = await videoFps(file);
  const n = Number(await ffprobe(file, ['-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets']));
  return { seconds: n / fps, frames: n, fps };
}

/** The draft is as long as the timeline, to within one draft frame. */
export function checkLength(measured: { seconds: number; fps: number }, timeline: Timeline): CheckFailure[] {
  const want = timeline.reduce((s, b) => s + b.seconds, 0);
  const tol = 1 / measured.fps + 1e-6;
  return Math.abs(measured.seconds - want) > tol
    ? [{ check: 'length', message: `the draft is ${measured.seconds.toFixed(3)} s long; the timeline is ${want.toFixed(3)} s (allowed: one frame, ${tol.toFixed(3)} s)` }]
    : [];
}

/** Decodes a file's first audio track as mono samples at 48 kHz, or null if it has none. */
export async function readAudio(file: string): Promise<Float32Array | null> {
  const has = await ffprobe(file, ['-select_streams', 'a', '-show_entries', 'stream=index']);
  if (!has) return null;
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'], { encoding: 'buffer', maxBuffer: 1 << 30 });
  const b = stdout as Buffer;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** The sound is present, not silent and not clipped. */
export function checkSound(samples: Float32Array | null): CheckFailure[] {
  if (!samples || samples.length === 0) return [{ check: 'sound', message: 'the draft has no sound track' }];
  let q = 0, full = 0;
  for (const v of samples) { q += v * v; if (Math.abs(v) >= CLIP_LEVEL) full++; }
  const rms = Math.sqrt(q / samples.length);
  if (rms < SILENT_RMS) return [{ check: 'sound', message: `the sound is silent (level ${rms.toExponential(2)} of full scale over the whole track)` }];
  if (full / samples.length > CLIP_SHARE) {
    return [{ check: 'sound', message: `the sound is clipped: ${((100 * full) / samples.length).toFixed(2)} % of samples are at full scale` }];
  }
  return [];
}

export interface CheckReport {
  ok: boolean;
  failures: CheckFailure[];
  /** What was measured, for the logs and the tests. */
  measured: { seconds: number; frames: number; fps: number; bands: ReturnType<typeof edgeBands>; samples: number };
}

/** Every mechanical check, on one draft and the page probe of the same film files. */
export async function runChecks(input: {
  draftFile: string;
  probe: ProbeResult;
  timeline: Timeline;
  scene: SceneDeclaration;
  beats: RenderBeat[];
  words: Word[];
  maxStillSeconds: number;
}): Promise<CheckReport> {
  const [small, edges, length, audio] = await Promise.all([
    readFrames(input.draftFile, 54, 96),
    readFrames(input.draftFile, 108, 192),
    draftSeconds(input.draftFile),
    readAudio(input.draftFile),
  ]);
  const failures = [
    ...checkPicture(small),
    ...checkFrameBands(edges),
    ...checkGeometry(input.probe),
    ...checkFrozen(small, input.maxStillSeconds),
    ...checkSubjects(input.probe, input.scene, input.beats, input.words),
    ...checkHookText(input.probe, input.timeline, input.beats, input.words),
    ...checkLength(length, input.timeline),
    ...checkSound(audio),
  ];
  return { ok: failures.length === 0, failures, measured: { ...length, bands: edgeBands(edges), samples: input.probe.samples.length } };
}
