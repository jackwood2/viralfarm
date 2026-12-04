// Stand-ins for the runner's injected parts, for tests and the smoke run: a renderer, a voice tool and a frame viewer
// that write small placeholder files and report what they are told to, and a SessionRecordStore in memory. None of
// them renders, speaks or decodes anything. The real ones are worker/ (in a job container), a voice provider behind
// lib/credits' chargeUpfront, and a frame extractor: not built here (README).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { WORKSPACE, type SessionRecordStore } from './contract';
import type { CheckReport, Frame, FrameViewer, RenderRequest, RenderResult, Renderer, TechnicalFault, VoiceRequest, VoiceResult, VoiceTool, WrittenFile } from './tools';
import { resolveInside } from './workspace';

/** A valid 1 x 1 PNG (a grey pixel). */
export const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Writes a file inside the workspace (folders made) and returns it as a tool reports it. */
function writeOut(workspaceDir: string, rel: string, data: Buffer): WrittenFile {
  const full = resolveInside(workspaceDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return { path: rel, sha256: sha256(data), bytes: data.length };
}

/** Bytes that start like an mp4 (an `ftyp` box), then `tag`: enough for the control plane's check; not playable. */
export function placeholderMp4(tag: string): Buffer {
  const head = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypisom'), 0, 0, 2, 0, ...Buffer.from('isomiso2')]);
  return Buffer.concat([head, Buffer.from(tag)]);
}

/** What the stand-in renderer does on its next render (the default: a video with no reports). */
export type RenderPlan =
  /** `sha256` / `bytes`: what to report instead of the file's own (a renderer that misreports; tests only). */
  | { outcome: 'video'; seconds?: number; reports?: CheckReport[]; costMicroCredits?: number; sha256?: string; bytes?: number | null }
  | { outcome: 'technical'; faults: TechnicalFault[]; costMicroCredits?: number }
  | { outcome: 'credits'; message?: string }
  | { outcome: 'error'; message: string; costMicroCredits?: number };

export class StandInRenderer implements Renderer {
  readonly calls: RenderRequest[] = [];
  readonly plans: RenderPlan[] = [];
  /** Called with each render's cost before it returns (the test deducts it from its balance). */
  onCharge: (creatorId: string, microCredits: number) => void = () => {};
  /**
   * If set, each render's cost is charged through it before the render "runs" (e.g. lib/credits' chargeUpfront, kind
   * renderer); false means the balance did not cover it, and the render is refused for credits with nothing charged.
   */
  charge: ((r: RenderRequest, microCredits: number) => Promise<boolean>) | null = null;
  constructor(public defaultCostMicroCredits = 2_000_000) {}
  async render(r: RenderRequest): Promise<RenderResult> {
    this.calls.push({ ...r, beats: r.beats.map((b) => ({ ...b })) });
    const p: RenderPlan = this.plans.shift() ?? { outcome: 'video' };
    if (p.outcome === 'credits') return { ok: false, refused: 'credits', message: p.message ?? 'the balance does not cover a renderer block', costMicroCredits: 0 };
    const cost = p.costMicroCredits ?? this.defaultCostMicroCredits;
    if (this.charge && !(await this.charge(r, cost))) return { ok: false, refused: 'credits', message: 'the balance does not cover a renderer block', costMicroCredits: 0 };
    this.onCharge(r.creatorId, cost);
    if (p.outcome === 'technical') return { ok: false, refused: 'technical', faults: p.faults, costMicroCredits: cost };
    if (p.outcome === 'error') return { ok: false, refused: 'error', message: p.message, costMicroCredits: cost };
    const out = writeOut(r.workspaceDir, `${WORKSPACE.renders}/${r.kind}.mp4`, placeholderMp4(`stand-in ${r.kind} of ${r.film} (${r.beats.length} beats) ${r.turnId} ${this.calls.length}\n`));
    const sha256 = p.sha256 ?? out.sha256;
    const bytes = p.bytes === undefined ? out.bytes : (p.bytes as number);
    return { ok: true, mp4Path: out.path, sha256, bytes, seconds: p.seconds ?? 20, reports: p.reports ?? [], costMicroCredits: cost };
  }
}

export type VoicePlan = { outcome: 'voice'; seconds?: number; costMicroCredits?: number } | { outcome: 'credits' | 'failed' | 'unavailable' | 'invalid'; message?: string };

export class StandInVoice implements VoiceTool {
  readonly calls: VoiceRequest[] = [];
  readonly plans: VoicePlan[] = [];
  onCharge: (creatorId: string, microCredits: number) => void = () => {};
  constructor(public defaultCostMicroCredits = 500_000) {}
  async speak(r: VoiceRequest): Promise<VoiceResult> {
    this.calls.push(r);
    const p: VoicePlan = this.plans.shift() ?? { outcome: 'voice' };
    if (p.outcome !== 'voice') {
      const message = p.message ?? (p.outcome === 'credits' ? 'the balance does not cover the voice' : p.outcome === 'failed' ? 'the voice provider failed every try; nothing was charged' : p.outcome === 'unavailable' ? 'voice is unavailable just now' : 'the text cannot be spoken');
      return { ok: false, refused: p.outcome, message, costMicroCredits: 0 };
    }
    const cost = p.costMicroCredits ?? this.defaultCostMicroCredits;
    this.onCharge(r.creatorId, cost);
    // Word timings at 2.6 words a second, as engine/GUIDE.md estimates them.
    const words = r.text.split(/\s+/).filter(Boolean).map((w, i) => ({ w, s: +(0.05 + i / 2.6).toFixed(2), e: +(0.05 + (i + 0.8) / 2.6).toFixed(2) }));
    const wordsFile = writeOut(r.workspaceDir, `${WORKSPACE.voice}/${r.name}.words.json`, Buffer.from(JSON.stringify(words)));
    const audio = writeOut(r.workspaceDir, `${WORKSPACE.voice}/${r.name}.wav`, Buffer.from(`RIFF stand-in voice: ${r.text}\n`));
    const seconds = p.seconds ?? (words.length ? words[words.length - 1].e : 0);
    return { ok: true, audio, words: wordsFile, seconds, costMicroCredits: cost };
  }
}

export class StandInViewer implements FrameViewer {
  readonly calls: { videoPath: string; seconds: number[] }[] = [];
  constructor(public costMicroCredits = 0) {}
  async frames(r: { videoPath: string; seconds: number[]; signal: AbortSignal }): Promise<{ frames: Frame[]; costMicroCredits: number }> {
    if (!fs.existsSync(r.videoPath)) throw new Error(`no video at ${path.basename(r.videoPath)}`);
    this.calls.push({ videoPath: r.videoPath, seconds: [...r.seconds] });
    return { frames: r.seconds.map((s) => ({ seconds: s, mimeType: 'image/png', data: TINY_PNG })), costMicroCredits: this.costMicroCredits };
  }
}

/** A SessionRecordStore in memory, de-duplicating by entry uuid (the SDK's advice, evidence section 5). */
export class MemorySessionRecordStore implements SessionRecordStore {
  readonly records = new Map<string, unknown[]>();
  readonly appends: { projectId: string; sessionId: string; count: number }[] = [];
  loads = 0;
  failAppends = false;
  async append(projectId: string, sessionId: string, entries: unknown[]): Promise<void> {
    if (this.failAppends) throw new Error('stand-in store: append refused');
    const k = `${projectId}\u0000${sessionId}`;
    const have = this.records.get(k) ?? [];
    const seen = new Set(have.map((e) => (e as { uuid?: string })?.uuid).filter(Boolean));
    for (const e of entries) {
      const u = (e as { uuid?: string })?.uuid;
      if (u && seen.has(u)) continue;
      if (u) seen.add(u);
      have.push(JSON.parse(JSON.stringify(e)));
    }
    this.records.set(k, have);
    this.appends.push({ projectId, sessionId, count: entries.length });
  }
  async load(projectId: string, sessionId: string): Promise<unknown[] | null> {
    this.loads += 1;
    const r = this.records.get(`${projectId}\u0000${sessionId}`);
    return r ? JSON.parse(JSON.stringify(r)) : null;
  }
}
