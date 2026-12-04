// Helpers for the render pipeline's tests (worker/, REQ-TECH-12, 31 to 40, 44): temporary folders, a
// synthetic voice (there is no voice recording in the repository and none may be added), the sample
// film's word timings and beats, and whether Docker is running.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const SAMPLE = '/engine/films/sample/film.js';
export const fixtureFilm = (name: string) => `/tests/fixtures/films/${name}/film.js`;
export const repoRoot = path.resolve(__dirname, '..', '..');

/** The sample film's word timings (a fixture: engine/films/sample/words.json). */
export const sampleWords = (): { w: string; s: number; e: number }[] =>
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'engine/films/sample/words.json'), 'utf8'));

/** The sample film's beats: which word starts the narration of each shot ("You", "Up", "Then"). */
export const SAMPLE_BEATS = [
  { shot: 'hook', word: 0 },
  { shot: 'rise', word: 8 },
  { shot: 'land', word: 15 },
];

/** A fresh temporary folder, removed by the returned function. */
export function tempDir(label: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-worker-${label}-`));
  return { dir, file: (name: string) => path.join(dir, name), remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** A synthetic voice: a 440 Hz tone of `seconds`, 48 kHz mono WAV, made with ffmpeg. */
export function makeTone(file: string, seconds: number, freq = 440) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`, '-c:a', 'pcm_s16le', file]);
  return file;
}

/** A synthetic voice with a known onset: silence until `onset` seconds, then a 440 Hz tone, `seconds` long in all. */
export function makeVoiceWithOnset(file: string, seconds: number, onset: number) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc=if(gte(t\\,${onset})\\,0.5*sin(2*PI*440*(t-${onset}))\\,0):s=48000:d=${seconds}`,
    '-c:a', 'pcm_s16le', file]);
  return file;
}

/** Decoded audio of a file, mono float samples at 48 kHz, from `from` seconds for `dur` seconds (all if omitted). */
export function audioSamples(file: string, from = 0, dur?: number): Float32Array {
  const args = ['-v', 'error', '-i', file, '-map', '0:a:0', '-ss', String(from), ...(dur ? ['-t', String(dur)] : []), '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'];
  const raw = execFileSync('ffmpeg', args, { maxBuffer: 256 << 20 });
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
}

/** The time (seconds) of the first decoded audio sample louder than `level`. */
export function onsetOf(file: string, level = 0.1): number {
  const x = audioSamples(file);
  const i = x.findIndex((v) => Math.abs(v) > level);
  return i < 0 ? NaN : i / 48000;
}

/** Every packet of a stream: { pts, dts, flags } in decode order (stream 'v:0' or 'a:0'). */
export function packets(file: string, stream: string): { pts: number; dts: number; flags: string }[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'packet=pts,dts,flags', '-of', 'csv=p=0', file]).toString();
  return out.trim().split('\n').filter(Boolean).map((l) => { const [pts, dts, flags] = l.split(','); return { pts: Number(pts), dts: Number(dts), flags }; });
}

/** Per-frame (or, with `copy`, per-packet) MD5s of a file's video stream, from ffmpeg's framemd5. */
export function frameHashes(file: string, { copy = false, frames }: { copy?: boolean; frames?: number } = {}): string[] {
  const args = ['-v', 'error', '-i', file, '-map', '0:v:0'];
  if (frames) args.push('-frames:v', String(frames));
  if (copy) args.push('-c', 'copy');
  args.push('-f', 'framemd5', '-');
  const out = execFileSync('ffmpeg', args, { maxBuffer: 64 << 20 }).toString();
  return out.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop()!.trim());
}

/** Picture types of every frame in order, e.g. "IBBP...". */
export function pictTypes(file: string): string {
  return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pict_type', '-of', 'csv=p=0', file])
    .toString().split('\n').map((s) => s.trim().replace(/,$/, '')).filter(Boolean).join('');
}

/** ffprobe's streams and format, as JSON. */
export function probeJson(file: string): any {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file]).toString());
}

/** True if a Docker daemon answers. */
export function dockerRunning(): boolean {
  const r = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 20_000 });
  return r.status === 0 && !!r.stdout.trim();
}
