// Types for the render pipeline's public API (worker/index.mjs). See worker/README.md.

export interface Config {
  DRAFT_SCALE: number; DRAFT_FPS: number; SYNC_TOLERANCE_MS: number; PAGE_READY_TIMEOUT: number; FRAME_TIMEOUT: number;
  MIN_VIDEO_SECONDS: number; MAX_VIDEO_SECONDS: number; FINAL_FPS: number; ENCODE_QP: number; ENCODE_THREADS: number; FINAL_MAX_VIDEO_KBPS: number;
  TIME_CHECK_FRAMES: number; TIME_CHECK_RANDOM: number; TIME_CHECK_STRIDE: number; TIME_CHECK_SAMPLES: number;
  TIME_CHECK_MODE: 'sampled' | 'full';
  DRAFT_MATCH_MAX: number; DRAFT_MATCH_LOCAL_MAX: number; DRAFT_MATCH_FRAMES: number; MIN_FRAME_WIDTH: number; CUT_RATIO: number; CUT_NOISE_FLOOR: number; CONTINUOUS_CUT_RATIO: number;
  CONTINUOUS_WINDOW: number; AUDIO_START: 'trim-priming-silent-start' | 'late-21ms' | 'edit-list';
}
export function config(): Config;
export const CONFIG_NAMES: string[];

export type RenderErrorCode = 'bad-input' | 'page-not-ready' | 'page-error' | 'frame-timeout' | 'outside-request' | 'renderer'
  | 'time-dependence' | 'draft-mismatch' | 'encode' | 'join-mismatch' | 'join-gap' | 'audio' | 'length' | 'sync';
export class RenderError extends Error {
  constructor(code: RenderErrorCode, message: string, details?: unknown);
  code: RenderErrorCode;
  details?: unknown;
}

export type Mode = 'chrome' | 'swiftshader' | 'gpu';
export interface RenderOptions {
  film: string; first: number; count: number; scale?: number; fps?: number; out: string; mode?: Mode;
  pageReadyTimeout?: number; frameTimeout?: number; timeCheckFrames?: number; timeCheckRandom?: number;
  timeCheckMode?: 'sampled' | 'full'; timeCheckSamples?: number;
  inputs?: unknown; filmHash?: string; keepFrames?: string | null; log?: ((line: string) => void) | null;
}
export interface SegmentRecord {
  kind: 'segment'; version: number; film: string; filmHash: string; first: number; count: number; fps: number; scale: number;
  width: number; height: number; seconds: number; renderer: string; browser: string; mode: Mode; image: string;
  gop: number; filmFrames: number; encoder: { ffmpeg: string; args: string[] }; sha256: string;
  head: { frame: number; png: string; decoded: string }; tail: { frame: number; png: string; decoded: string } | null;
  timeCheckPlan: { mode: 'full'; sampled: number; random: number; seed: string; stride: number } | { mode: 'sampled'; samples: number; seed: string };
  timeCheck: { frame: number; differing: number; why: string }[];
  /** The order pass (TIME_CHECK_MODE full); null in sampled mode. */
  orderCheck: { frames: number; scale: number; stride: number; differing: number } | null;
  draftCheck: { frames: { frame: number; change: number; local: number; at: [number, number] }[]; frame: number | null; change: number; max: number; local: number; localMax: number } | null; checkMs: number;
  loaded: string[]; blocked: string[]; file: string; drawMsPerFrame: number; totalMs: number;
}
export function render(opts: RenderOptions): Promise<SegmentRecord>;
export function readRecord(file: string): any;
export function recordPath(file: string): string;
export function timeCheckSamples(first: number, count: number, k: number): number[];
export function checkedFrames(first: number, count: number, k: number, gop: number, filmN: number): { frames: number[]; tail: number | null };
export function sampledFrames(first: number, count: number, gop: number, samples: number, seed: string): number[];
export function randomFrames(first: number, count: number, gop: number, r: number, seed: string): number[];
export function draftMatchFrames(first: number, count: number, k: number, seed: string): number[];
export function draftDifference(page: any, a: Buffer, b: Buffer): Promise<{ change: number; local: number; at: [number, number] }>;
export function localChange(a: number[], b: number[], gx?: number, gy?: number): { value: number; at: [number, number] };
export function filmHash(film: string, inputs?: unknown): string;
export function firstFrameMd5(file: string): Promise<string>;

export interface FilmRecord {
  kind: 'film'; version: number; film: string; filmHash: string; frames: number; fps: number; width: number; height: number;
  seconds: number; audioSeconds: number; videoSeconds: number; renderer: string; browser: string; mode: Mode;
  image: string; encoder: { ffmpeg: string; args: string[] }; segments: { file: string; first: number; count: number }[];
  audio: string[]; audioStart: string; audioAdvanceSamples: number; sha256: string; file: string;
  /** REQ-TECH-95: the final's capped encode after the join; null when the joined pictures were kept as they are. */
  videoCap?: { maxKbps: number; bufsizeKbits: number; crf: number; ffmpeg: string; args: string[]; videoBytesBefore: number; videoBytesAfter: number } | null;
  bytes?: number;
  [extra: string]: unknown;
}
export interface JoinOptions {
  segments: string[]; audio: string | string[]; out: string; lengthBounds?: { min: number; max: number } | null;
  expectFrames?: number | null; extra?: Record<string, unknown>;
  /** REQ-TECH-95: encode the joined pictures once more at constant quality under this cap (kilobits per second). */
  maxVideoKbps?: number | null;
}
export function join(opts: JoinOptions): Promise<FilmRecord>;
export const MUST_MATCH: string[];
export const AAC_PRIMING: number;

export interface Chunk { first: number; count: number }
export function plan(opts: { frames: number; chunkFrames: number; fps?: number }): Chunk[];
export function filmFrames(end: number, fps: number): number;
export function filmInfo(opts: { film: string; mode?: Mode; timeout?: number }): Promise<{ end: number; shots: [number, string][]; kinds: Record<string, 'cut' | 'continuous'>; renderer: string; browser: string }>;

export interface Word { w: string; s: number; e: number }
export interface Beat { shot: string; word: number }
export interface SyncBeat { shot: string; word: number; text: string; shotStart: number; narrationStart: number; firstFrame: number; frameTime: number; offsetMs: number; ok: boolean }
export interface CutCheck { shot: string; kind: 'cut' | 'continuous'; frame: number; before?: number; at?: number; after?: number; ok: boolean; why?: string }
export interface SyncResult { ok: boolean; fps: number; toleranceMs: number; beats: SyncBeat[]; failures: SyncBeat[]; cuts?: CutCheck[] }
export function checkSync(opts: { shots: [number, string][]; beats: Beat[]; words: Word[] | string; fps: number; toleranceMs?: number; end?: number | null }): SyncResult;
export function validateWords(list: Word[], end?: number | null): void;
export const WORD_OVERLAP: number;
export function measureCuts(opts: { p: any; fps: number; ratio: number; floor: number; contRatio: number; window: number; draw: (n: number) => Promise<Buffer>; pose?: (n: number) => Promise<any> }): Promise<CutCheck[]>;
export function assertCuts(cuts: CutCheck[], opts: { ratio: number; floor: number }): void;
export function blocks(page: any, png: Buffer): Promise<number[]>;
export function change(a: number[], b: number[]): number;
export function colourBlocks(page: any, png: Buffer): Promise<{ r: number[]; g: number[]; b: number[] }>;
export function colourDiff(a: { r: number[]; g: number[]; b: number[] }, b: { r: number[]; g: number[]; b: number[] }): number[];
export function syncReport(opts: { film: string; beats: Beat[]; words: Word[] | string; fps?: number; toleranceMs?: number; mode?: Mode; timeout?: number; scale?: number }): Promise<SyncResult>;
export function firstFrameAt(start: number, fps: number): number;
export function describeSyncFailures(r: SyncResult): string;

export interface RenderFilmOptions {
  film: string; audio: string | string[]; out: string; draft?: boolean; scale?: number; fps?: number; chunkFrames?: number;
  concurrency?: number; beats?: Beat[]; words?: Word[] | string; skipSync?: boolean; keepSegments?: boolean;
  lengthBounds?: { min: number; max: number }; mode?: Mode; pageReadyTimeout?: number; frameTimeout?: number;
  timeCheckFrames?: number; timeCheckRandom?: number; timeCheckMode?: 'sampled' | 'full'; timeCheckSamples?: number;
  log?: ((line: string) => void) | null;
}
export function renderFilm(opts: RenderFilmOptions): Promise<{ file: string; record: FilmRecord; segments: string[]; segmentRecords: SegmentRecord[]; sync: SyncResult | null }>;

export function encodeFrames(opts: { pattern: string; first: number; count: number; fps: number; scale: number; out: string; qp?: number; threads?: number; single?: boolean }): Promise<string[]>;
export function encodeSettings(opts: { fps: number; qp: number; threads: number }): string[];
export function cappedEncodeSettings(opts: { fps: number; crf: number; threads: number; maxKbps: number }): string[];
export function sha256File(file: string): string;
export function decodeProblems(file: string): Promise<string>;
export function editLists(file: string): number;
export function probe(file: string, opts?: { count?: boolean; data?: boolean }): Promise<any>;
export function topLevelBoxes(file: string): { type: string; offset: number; size: number }[];
export function sizeFor(scale: number): { width: number; height: number };
export function gopFor(fps: number): number;
export function ffmpegVersion(): string;
export function imageIdentity(): string;
export function measuredParts(inImage?: boolean): [string, string[]][];
export const IMAGE_ID_FILE: string;
export function openFilm(opts: { film: string; mode?: Mode; timeout?: number; scale?: number }): Promise<any>;
export function allowedPrefixes(film: string): string[];
