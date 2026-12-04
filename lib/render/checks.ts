// What a rendered video is judged by (REQ-PROD-71, DECISIONS-PENDING 81): technical faults refuse it; everything
// else is a REPORT to the agent, with where and how much, which refuses nothing.
//
// Refused (TechnicalFault), what no creator wants:
//   does_not_play           ffprobe cannot read it, or it does not decode cleanly (worker/ffmpeg.mjs decodeProblems)
//   wrong_size              its picture is not the size this render was asked for (worker/ffmpeg.mjs sizeFor)
//   wrong_length            its frame count or rate is not the film's (worker/plan.mjs filmFrames), or its length is
//                           outside MIN_VIDEO_SECONDS..MAX_VIDEO_SECONDS
//   no_sound                no sound track, or a silent one (lib/pipeline checkSound); the render tool is always given
//                           the voice, so a film always declares sound
//   frames_depend_on_order  set by the renderer from the worker's `time-dependence` (REQ-TECH-33, as built)
// Reported (CheckReport), each measured by the function named, with its thresholds where they already are:
//   blank, unchanging       lib/pipeline checkPicture
//   bands                   lib/pipeline checkFrameBands
//   frame_geometry          lib/pipeline checkGeometry (the page's picture moved or shrunk)
//   still                   lib/pipeline checkFrozen (MAX_STILL_SECONDS)
//   subject_out_of_frame    lib/pipeline checkSubjects, on the things the film marks (below)
//   missing_hook_text       lib/pipeline checkHookText, the first beat being the hook
//   clipped_sound           lib/pipeline checkSound's clipping
//   out_of_sync             the worker's syncReport (SYNC_TOLERANCE_MS)
//   declared_cut_missing, undeclared_cut, shot_start_subject_late
//                           the worker's measureCuts (CUT_RATIO, CUT_NOISE_FLOOR, CONTINUOUS_CUT_RATIO)
//   draft_differs_from_full_size   a draft: the worker's own draft comparison per segment (DRAFT_MATCH_MAX,
//                           DRAFT_MATCH_LOCAL_MAX), which the box is told never to refuse on
//   draft_differs_from_final       a final: the latest draft of the same film files against the final, frame by frame,
//                           with the worker's colourDiff and localChange and the same two limits (REQ-TECH-39)
//
// "Subjects": the new loop has no scene declaration naming each beat's subjects (lib/pipeline's scene.json). The
// subjects of a beat are taken to be what its shot opens on: the things the film marks (E.markThing) that are at least
// partly in frame at the beat's first probed frame and in the scene at every probed frame of it. A thing the scene holds
// but the shot does not open on (the sample's car below while you rise) is not judged there; a subject that then
// leaves the frame is reported.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  checkFrameBands, checkFrozen, checkGeometry, checkHookText, checkPicture, checkSound, checkSubjects, readAudio, readFrames,
  type CheckFailure,
} from '../pipeline/checks';
import type { ProbeResult } from '../pipeline/probe';
import type { SceneDeclaration } from '../pipeline/scene';
import { beatSpans } from '../pipeline/scene';
import type { Timeline } from '../agent';
import { colourDiff, decodeProblems, filmFrames, localChange, probe as ffprobeJson, sizeFor, type Config as WorkerConfig } from '../../worker/index.mjs';
import type { CheckReport, TechnicalFault } from '../runner/tools';
import type { DraftCheckRecord, DriverResult } from './driver';

const run = promisify(execFile);
export interface Word { w: string; s: number; e: number }
type Beat = { shot: string; word: number };

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The limits of the draft comparison at a scale, as the worker computes them (worker/render.mjs): at 0.5 or more as set, growing as 0.5 / scale below. */
export function draftLimits(worker: WorkerConfig, scale: number): { max: number; localMax: number } {
  const grow = Math.max(1, 0.5 / scale);
  return { max: r2(worker.DRAFT_MATCH_MAX * grow), localMax: r2(worker.DRAFT_MATCH_LOCAL_MAX * grow) };
}

const report = (check: string, message: string, from?: number, to?: number): CheckReport => ({ check, message, ...(from !== undefined ? { from: r2(from) } : {}), ...(to !== undefined ? { to: r2(to) } : {}) });
/** lib/pipeline's messages print times unrounded (t = 0.06666666666666667 s): two decimals are enough for a reader. */
const tidy = (m: string) => m.replace(/\d+\.\d{4,}/g, (x) => String(Math.round(Number(x) * 100) / 100));
const fromFailure = (check: string, f: CheckFailure, to?: number): CheckReport => report(check, tidy(f.message), f.at, to);

// ---------------------------------------------------------------------------------------------
// Technical faults
// ---------------------------------------------------------------------------------------------

export interface Expected { width: number; height: number; fps: number; frames: number; minSeconds: number; maxSeconds: number }

export interface FileFacts { width: number; height: number; fps: number; frames: number; seconds: number; hasAudio: boolean }

/** The file's technical faults (empty: none), with what was measured. */
export async function technicalFaults(file: string, want: Expected): Promise<{ faults: TechnicalFault[]; facts: FileFacts | null; audio: Float32Array | null }> {
  let j: { streams: { codec_type: string; width?: number; height?: number; r_frame_rate?: string; nb_read_frames?: string }[] };
  try { j = await ffprobeJson(file, { count: true }); } catch (e) {
    return { faults: [{ check: 'does_not_play', message: `the file cannot be read as a video: ${String((e as Error).message).slice(0, 300)}` }], facts: null, audio: null };
  }
  const v = j.streams.find((s) => s.codec_type === 'video');
  if (!v) return { faults: [{ check: 'does_not_play', message: 'the file has no picture' }], facts: null, audio: null };
  const problems = await decodeProblems(file);
  if (problems) return { faults: [{ check: 'does_not_play', message: `the file does not decode cleanly: ${problems.slice(0, 300)}` }], facts: null, audio: null };
  const [a, b] = String(v.r_frame_rate ?? '0/1').split('/').map(Number);
  const facts: FileFacts = { width: v.width ?? 0, height: v.height ?? 0, fps: b ? a / b : a, frames: Number(v.nb_read_frames ?? 0), seconds: 0, hasAudio: j.streams.some((s) => s.codec_type === 'audio') };
  facts.seconds = facts.fps > 0 ? facts.frames / facts.fps : 0;
  const faults: TechnicalFault[] = [];
  if (facts.width !== want.width || facts.height !== want.height) faults.push({ check: 'wrong_size', message: `the picture is ${facts.width} x ${facts.height}; this render must be ${want.width} x ${want.height}` });
  if (Math.abs(facts.fps - want.fps) > 1e-6) faults.push({ check: 'wrong_length', message: `the video runs at ${r2(facts.fps)} frames a second, not ${want.fps}` });
  else if (facts.frames !== want.frames) faults.push({ check: 'wrong_length', message: `the video has ${facts.frames} frames; the film's length gives ${want.frames} at ${want.fps} frames a second` });
  if (facts.seconds < want.minSeconds - 1e-9 || facts.seconds > want.maxSeconds + 1e-9) faults.push({ check: 'wrong_length', message: `the video is ${facts.seconds.toFixed(3)} s long; it must be between ${want.minSeconds} and ${want.maxSeconds} s` });
  const audio = await readAudio(file);
  for (const f of checkSound(audio)) {
    if (/clipped/.test(f.message)) continue; // a report, below
    faults.push({ check: 'no_sound', message: f.message.replace(/^the draft/, 'the video') });
  }
  return { faults, facts, audio };
}

// ---------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------

/** Each beat's subjects: what its shot opens on (above). */
export function sceneFromProbe(probe: ProbeResult, beats: Beat[], words: Word[]): SceneDeclaration {
  const spans = beatSpans(beats, words, probe.end);
  return {
    beats: beats.map((b, k) => {
      const samples = probe.samples.filter((s) => s.t >= spans[k].from - 1e-9 && s.t < spans[k].to);
      if (!samples.length) return { shot: b.shot, subjects: [] };
      // a beat is about what its shot opens on: the things at least partly in frame at its first sample, and named in
      // every sample of it (a thing the scene holds but the shot never shows, like a car below while you rise, is not)
      const sets = samples.map((s) => new Set(s.things.map((x) => x.name)));
      const opens = new Set(samples[0].things.filter((x) => x.frac > 0).map((x) => x.name));
      return { shot: b.shot, subjects: [...opens].filter((n) => sets.every((x) => x.has(n))).sort() };
    }),
  };
}

/** The first beat is the hook (the engine's guide: the film opens on its hook). Only `type` is read. */
export function hookTimeline(beats: Beat[]): Timeline {
  return beats.map((_, k) => ({ type: k === 0 ? 'hook' : k === beats.length - 1 ? 'cta' : 'body', text: '', seconds: 0 })) as unknown as Timeline;
}

export interface ReportInput {
  file: string;
  facts: FileFacts;
  audio: Float32Array | null;
  probe: ProbeResult | null;
  driver: Extract<DriverResult, { ok: true }>;
  beats: Beat[];
  words: Word[];
  maxStillSeconds: number;
  kind: 'draft' | 'final';
  scale: number;
  worker: WorkerConfig;
  /** A final: the latest draft of the same film files (null: none to compare with). */
  draft?: { file: string; fps: number; scale: number } | null;
}

export async function videoReports(i: ReportInput): Promise<CheckReport[]> {
  const out: CheckReport[] = [];
  const [small, edges] = await Promise.all([readFrames(i.file, 54, 96), readFrames(i.file, 108, 192)]);
  for (const f of checkPicture(small)) out.push(fromFailure(f.check === 'blank' ? 'blank' : 'unchanging', f));
  for (const f of checkFrameBands(edges)) out.push(fromFailure('bands', f));
  for (const f of checkFrozen(small, i.maxStillSeconds)) {
    const len = Number(/frozen for ([\d.]+) s/.exec(f.message)?.[1]);
    out.push(fromFailure('still', f, Number.isFinite(len) && f.at !== undefined ? f.at + len : undefined));
  }
  for (const f of checkSound(i.audio)) if (/clipped/.test(f.message)) out.push(fromFailure('clipped_sound', { ...f, message: f.message }));
  if (i.probe) {
    for (const f of checkGeometry(i.probe)) out.push(fromFailure('frame_geometry', f));
    const scene = sceneFromProbe(i.probe, i.beats, i.words);
    for (const f of checkSubjects(i.probe, scene, i.beats, i.words)) out.push(fromFailure('subject_out_of_frame', f));
    for (const f of checkHookText(i.probe, hookTimeline(i.beats), i.beats, i.words)) out.push(fromFailure('missing_hook_text', f));
  }
  out.push(...syncReports(i.driver.sync));
  if (i.kind === 'draft') out.push(...draftCheckReports(i.driver.draftChecks, i.worker, i.scale, i.facts.fps));
  if (i.kind === 'final' && i.draft) out.push(...(await draftAgainstFinal(i.draft, i.file, i.facts.fps, i.worker)));
  return out;
}

export function syncReports(sync: Extract<DriverResult, { ok: true }>['sync']): CheckReport[] {
  const out: CheckReport[] = [];
  for (const b of sync.failures) {
    out.push(report('out_of_sync', `beat "${b.shot}" starts at ${b.frameTime.toFixed(3)} s (its first frame), ${Math.abs(b.offsetMs)} ms ${b.offsetMs > 0 ? 'after' : 'before'} its first word "${b.text}" (word ${b.word}, spoken at ${b.narrationStart.toFixed(3)} s); the tolerance is ${sync.toleranceMs} ms. Move the shot's start in the film's shots, or the beat's first word`, Math.min(b.frameTime, b.narrationStart), Math.max(b.frameTime, b.narrationStart)));
  }
  for (const c of sync.cuts ?? []) {
    if (c.ok) continue;
    const t = c.frame / sync.fps;
    if (c.kind === 'cut') out.push(report('declared_cut_missing', `shot "${c.shot}" is declared to cut at ${t.toFixed(3)} s (frame ${c.frame}), but the picture changes by ${c.at} there against ${c.before} before and ${c.after} after: no cut is seen. If the camera moves into this shot, declare it [start, "${c.shot}", "continuous"]`, t));
    else if (/hard cut/.test(c.why ?? '')) out.push(report('undeclared_cut', `shot "${c.shot}" is declared continuous from ${t.toFixed(3)} s, but the picture shows ${c.why}: a cut no shot declares. Declare the cut where the picture makes it`, t));
    else out.push(report('shot_start_subject_late', `shot "${c.shot}" (continuous, from ${t.toFixed(3)} s): ${c.why}`, t, t + 0.5));
  }
  return out;
}

export function draftCheckReports(checks: DraftCheckRecord[], worker: WorkerConfig, scale: number, fps: number): CheckReport[] {
  const { max, localMax } = draftLimits(worker, scale);
  const over = checks.flatMap((c) => c.frames).filter((f) => f.change > max || f.local > localMax);
  if (!over.length) return [];
  const worst = over.reduce((w, f) => (f.local - localMax > w.local - localMax ? f : w), over[0]);
  return [report('draft_differs_from_full_size', `${over.length} of the ${checks.flatMap((c) => c.frames).length} draft frames drawn again at full size differ from the draft: worst frame ${worst.frame} (${(worst.frame / fps).toFixed(2)} s), mean colour difference ${worst.change} (limit ${max}), ${worst.local} (limit ${localMax}) around (${worst.at[0] * 20}, ${worst.at[1] * 20}) px of the 1080 x 1920 frame. The film draws something differently at a different drawing size, so the final may not look like this draft there`, worst.frame / fps)];
}

/** Block-averaged colour of every frame of a video at 54 x 96 (whole 20 px or 10 px blocks: ffmpeg's area average). */
async function colourGrids(file: string): Promise<{ r: number[]; g: number[]; b: number[] }[]> {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-vf', 'scale=54:96:flags=area,format=rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer', maxBuffer: 1 << 30 });
  const buf = stdout as unknown as Buffer, n = 54 * 96, out: { r: number[]; g: number[]; b: number[] }[] = [];
  for (let o = 0; o + n * 3 <= buf.length; o += n * 3) {
    const r = new Array<number>(n), g = new Array<number>(n), b = new Array<number>(n);
    for (let k = 0; k < n; k++) { r[k] = buf[o + 3 * k]; g[k] = buf[o + 3 * k + 1]; b[k] = buf[o + 3 * k + 2]; }
    out.push({ r, g, b });
  }
  return out;
}

/** REQ-TECH-39 as a report on the final: each frame of the draft against the final's frame at the same time. */
export async function draftAgainstFinal(draft: { file: string; fps: number; scale: number }, finalFile: string, finalFps: number, worker: WorkerConfig): Promise<CheckReport[]> {
  const [d, f] = await Promise.all([colourGrids(draft.file), colourGrids(finalFile)]);
  const { max, localMax } = draftLimits(worker, draft.scale);
  const over: { t: number; change: number; local: number; at: [number, number] }[] = [];
  d.forEach((g, i) => {
    const t = i / draft.fps, j = Math.round(t * finalFps);
    if (j >= f.length) return;
    const diff = colourDiff(g, f[j]);
    const change = diff.reduce((s, v) => s + v, 0) / diff.length;
    const loc = localChange(diff, diff.map(() => 0));
    if (change > max || loc.value > localMax) over.push({ t, change: r2(change), local: r2(loc.value), at: loc.at as [number, number] });
  });
  if (!over.length) return [];
  const worst = over.reduce((w, x) => (x.local > w.local ? x : w), over[0]);
  return [report('draft_differs_from_final', `${over.length} of the draft's ${d.length} frames differ from the final at the same time more than a draft may (mean limit ${max}, local limit ${localMax}): worst at ${worst.t.toFixed(2)} s, mean ${worst.change}, local ${worst.local} around (${worst.at[0] * 20}, ${worst.at[1] * 20}) px. What the creator was shown in the draft is not quite what the final shows there`, over[0].t, over[over.length - 1].t)];
}

/** The expected size, rate and frame count of a render (the worker's own rules). */
export function expected(o: { scale: number; fps: number; filmEnd: number; minSeconds: number; maxSeconds: number }): Expected {
  return { ...sizeFor(o.scale), fps: o.fps, frames: filmFrames(o.filmEnd, o.fps), minSeconds: o.minSeconds, maxSeconds: o.maxSeconds };
}
