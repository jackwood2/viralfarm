// The render driver: the one script run in the box for a render, handed to `node` on its standard input (the box's
// image is read-only outside its work folder, and nothing of the control plane's goes into the folder the film is
// served from; lib/pipeline's probe does the same). Written for the image's layout (/app); LocalBox maps it.
//
// It reads a spec file (argv[2]) and:
//   1. runs the worker's syncReport: each beat's first frame against its first word, and the picture at every shot
//      the film declares (a cut that is not there, a hidden cut in a continuous shot). It does NOT throw on those:
//      they come back as data and the control plane turns them into reports (REQ-PROD-71). A beat that names a shot
//      the film does not have, or a word the voice does not have, is the agent's mistake: `bad-input`, no render.
//   2. renders the film with the worker's renderFilm (skipSync: the check above stands in for its guard), as a
//      draft or the final: chunks, the time-only checks of REQ-TECH-33 (whose failure, `time-dependence`, refuses
//      the video), the join with the audio.
//   3. prints one line `VF_RESULT <json>`: { ok, sync, record, draftChecks } or { ok: false, code, message }, and EXITS
//      at once, whatever is still open (F3 of docs/verification/sandbox-gpu-2026-12-04.md: an image whose engine left
//      its page server listening after an error kept this process, and so the render and its charges, alive until
//      RENDER_TIMEOUT_MS). This script comes from the control plane, so the exit holds for any image, old or new.
export const DRIVER_SCRIPT = String.raw`
import fs from 'node:fs';
const say = (o) => {
  const line = '\nVF_RESULT ' + JSON.stringify(o) + '\n';
  // the result is the last thing this process does: nothing left open (a server, a browser) may keep it alive
  setTimeout(() => process.exit(0), 2000).unref();
  process.stdout.write(line, () => process.exit(0));
};
let spec;
try { spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch (e) { say({ ok: false, code: 'error', message: 'cannot read the spec: ' + String(e && e.message || e) }); }
if (spec) try {
  const { renderFilm } = await import('/app/worker/plan.mjs');
  const { syncReport } = await import('/app/worker/sync.mjs');
  const words = JSON.parse(fs.readFileSync(spec.words, 'utf8'));
  let sync;
  try {
    sync = await syncReport({ film: spec.film, beats: spec.beats, words, fps: spec.fps, scale: spec.scale });
  } catch (e) {
    if (e && e.code === 'bad-input') { say({ ok: false, code: 'bad-input', message: String(e.message) }); await new Promise(() => {}); }
    throw e;
  }
  const r = await renderFilm({
    film: spec.film, audio: spec.audio, out: spec.out, draft: spec.draft, scale: spec.scale, fps: spec.fps,
    chunkFrames: spec.chunkFrames, concurrency: spec.concurrency, skipSync: true,
    lengthBounds: { min: spec.minSeconds, max: spec.maxSeconds },
    timeCheckMode: spec.timeCheckMode, timeCheckSamples: spec.timeCheckSamples,
  });
  say({ ok: true, sync, record: r.record, draftChecks: r.segmentRecords.map((s) => s.draftCheck).filter(Boolean) });
} catch (e) {
  say({ ok: false, code: (e && e.code) || 'error', message: String((e && e.message) || e).slice(0, 4000) });
}
`;

export interface DriverSpec {
  film: string; audio: string; out: string; words: string;
  beats: { shot: string; word: number }[];
  draft: boolean; scale: number; fps: number; chunkFrames: number; concurrency: number;
  minSeconds: number; maxSeconds: number;
  timeCheckMode: 'sampled' | 'full'; timeCheckSamples: number;
}

export interface SyncBeatResult { shot: string; word: number; text: string; narrationStart: number; frameTime: number; offsetMs: number; ok: boolean }
export interface CutResult { shot: string; kind: 'cut' | 'continuous'; frame: number; before?: number; at?: number; after?: number; ok: boolean; why?: string }
export interface DraftCheckRecord { frames: { frame: number; change: number; local: number; at: [number, number] }[] }

export type DriverResult =
  | { ok: true; sync: { ok: boolean; fps: number; toleranceMs: number; beats: SyncBeatResult[]; failures: SyncBeatResult[]; cuts?: CutResult[] }; record: FilmRecordLike; draftChecks: DraftCheckRecord[] }
  | { ok: false; code: string; message: string };

export interface FilmRecordLike {
  film: string; filmHash: string; frames: number; fps: number; width: number; height: number; seconds: number;
  renderer: string; browser: string; mode: string; image: string; sha256: string; [k: string]: unknown;
}

/** The driver's result line from its standard output, or null. */
export function parseDriverOutput(stdout: string): DriverResult | null {
  const line = stdout.split('\n').reverse().find((l) => l.startsWith('VF_RESULT '));
  if (!line) return null;
  try { return JSON.parse(line.slice('VF_RESULT '.length)) as DriverResult; } catch { return null; }
}
