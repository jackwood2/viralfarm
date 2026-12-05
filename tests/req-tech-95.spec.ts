// REQ-TECH-95 (decision 119): a final video's size is bounded by a cap on its bitrate. RTM: "a busy film rendered as a
// final stays under the cap's size for its length; the same film without the cap does not; a final over the byte limit
// is refused and not delivered; the draft's encoding is unchanged".
//
//   1. the settings and the encoder's arguments (no browser);
//   2. a deliberately busy film (tests/fixtures/req-tech-95/busy: a wall of tiles, each a new random colour every frame,
//      swept fast by the camera, no blur) through the worker's real pipeline on this machine's browser: rendered as a
//      final (FINAL_MAX_VIDEO_KBPS at its stated value, 6000), and its same segments joined again with no cap; and the
//      same film as a draft;
//   3. the render tool (lib/render, a fake render process, lib/credits on Postgres): a final over VIDEO_MAX_BYTES is
//      refused before it reaches renders/, its size told to the agent, its rendering time charged (decision 72); a
//      draft of the same size is not refused.
//
// The size bound: x264's rate control under -maxrate and -bufsize lets a stream spend at most the cap times its length
// plus the buffer (the buffer starts nearly full), so a final of `s` seconds holds at most
// (cap x s + buffer) / 8 bytes of pictures, plus its audio (192 kbit/s) and the container.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance, purchaseCredits } from '../lib/credits';
import { RenderTool, readRenderConfig, type DriverResult, type RenderJob } from '../lib/render';
import type { ProbeResult } from '../lib/pipeline/probe';
import type { RenderRequest } from '../lib/runner';
import { renderFilm, join, config, cappedEncodeSettings, encodeSettings } from '../worker/index.mjs';
import { createLedgerTestDb, ENV as CREDITS_ENV, expectedMicroCredits, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { FakeClock, fakeProcess, makeVideo } from './helpers/render-fixtures';

const CAP_KBPS = 6000;          // FINAL_MAX_VIDEO_KBPS: its stated value (decision 119)
const AUDIO_KBPS = 192;         // the join's AAC rate (worker/join.mjs)
const CONTAINER_BYTES = 64_000; // room for the MP4's index and boxes on a few seconds of film
/** The most bytes a capped final of `seconds` may hold: (cap x seconds + one buffer of the cap) of pictures, the audio, the container. */
const bound = (seconds: number, capKbps = CAP_KBPS) => Math.ceil(((capKbps * 1000 * seconds + capKbps * 1000) + AUDIO_KBPS * 1000 * seconds) / 8) + CONTAINER_BYTES;

let dir: string;
const savedEnv = process.env.FINAL_MAX_VIDEO_KBPS;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-req-tech-95-')); delete process.env.FINAL_MAX_VIDEO_KBPS; });
afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env.FINAL_MAX_VIDEO_KBPS; else process.env.FINAL_MAX_VIDEO_KBPS = savedEnv;
});

describe('REQ-TECH-95: the setting and the encoder', () => {
  it('FINAL_MAX_VIDEO_KBPS is 6000 by default; 0 turns the cap off; a value under 100 kbit/s or not whole is refused', () => {
    expect(config().FINAL_MAX_VIDEO_KBPS).toBe(6000);
    for (const [v, ok] of [['8000', true], ['0', true], ['50', false], ['6000.5', false], ['lots', false]] as const) {
      process.env.FINAL_MAX_VIDEO_KBPS = v;
      try { if (ok) expect(config().FINAL_MAX_VIDEO_KBPS).toBe(Number(v)); else expect(() => config()).toThrow(/FINAL_MAX_VIDEO_KBPS/); } finally { delete process.env.FINAL_MAX_VIDEO_KBPS; }
    }
  });

  it('the capped encode keeps constant quality (-crf) under -maxrate with a matching -bufsize; the segments\' (and so the draft\'s) encode is the constant quantiser, unchanged', () => {
    const capped = cappedEncodeSettings({ fps: 30, crf: 23, threads: 4, maxKbps: CAP_KBPS });
    const at = (a: string[], k: string) => a[a.indexOf(k) + 1];
    expect(at(capped, '-crf')).toBe('23');
    expect(at(capped, '-maxrate')).toBe('6000k');
    expect(at(capped, '-bufsize')).toBe('6000k');
    expect(capped).not.toContain('-qp');
    const seg = encodeSettings({ fps: 15, qp: 23, threads: 4 });
    expect(seg).toEqual(['-c:v', 'libx264', '-preset', 'medium', '-qp', '23', '-threads', '4', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-bf', '2', '-b_strategy', '0', '-flags', '+cgop', '-video_track_timescale', '15360', '-an']);
    // the same picture structure as a segment's: only the rate control differs
    const strip = (a: string[], keys: string[]) => a.filter((_, i) => !keys.includes(a[i]) && !keys.includes(a[i - 1]));
    expect(strip(capped, ['-crf', '-maxrate', '-bufsize'])).toEqual(strip(encodeSettings({ fps: 30, qp: 23, threads: 4 }), ['-qp']));
  });
});

describe('REQ-TECH-95: a busy film through the worker\'s real pipeline', () => {
  const bounds = { min: 1, max: 90 };
  let tone: string;
  let fin: Awaited<ReturnType<typeof renderFilm>>;
  beforeAll(async () => {
    tone = path.join(dir, 'tone.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.9:sample_rate=48000', '-ac', '1', tone]);
    fin = await renderFilm({ film: '/tests/fixtures/req-tech-95/busy/film.js', audio: tone, out: path.join(dir, 'final.mp4'), skipSync: true, keepSegments: true, lengthBounds: bounds });
  }, 900_000);

  it('rendered as a final, it stays under the cap\'s size for its length; the same frames joined without the cap do not', async () => {
    const seconds = fin.record.seconds;
    const capped = fs.statSync(fin.file).size;
    const uncappedRec = await join({ segments: fin.segments, audio: tone, out: path.join(dir, 'uncapped.mp4'), lengthBounds: bounds });
    const uncapped = fs.statSync(path.join(dir, 'uncapped.mp4')).size;
    console.log(`REQ-TECH-95 busy film, ${seconds} s: final with the cap ${capped} bytes (${Math.round((capped * 8) / seconds / 1000)} kbit/s); without it ${uncapped} bytes (${Math.round((uncapped * 8) / seconds / 1000)} kbit/s); the bound ${bound(seconds)} bytes`);
    expect(fin.record.videoCap).toMatchObject({ maxKbps: CAP_KBPS, bufsizeKbits: CAP_KBPS, crf: config().ENCODE_QP });
    expect(fin.record.bytes).toBe(capped);
    expect(capped).toBeLessThanOrEqual(bound(seconds));
    expect(uncappedRec.videoCap).toBeNull();
    expect(uncapped).toBeGreaterThan(bound(seconds));
    expect(uncapped).toBeGreaterThan(2 * capped);
    // the capped final is a whole film: every frame, the audio, no edit list, the index first (join's own checks passed)
    expect(fin.record.frames).toBe(Math.round(seconds * 30));
  });

  it('the draft of the same film is not capped: its pictures are the joined segments, encoded with the constant quantiser as before', async () => {
    const draft = await renderFilm({ film: '/tests/fixtures/req-tech-95/busy/film.js', audio: tone, out: path.join(dir, 'draft.mp4'), draft: true, skipSync: true, lengthBounds: bounds });
    expect(draft.record.videoCap).toBeNull();
    expect(draft.record.encoder.args).toEqual(encodeSettings({ fps: config().DRAFT_FPS, qp: config().ENCODE_QP, threads: config().ENCODE_THREADS }));
    expect(draft.record.encoder.args).not.toContain('-maxrate');
    console.log(`REQ-TECH-95 busy film draft: ${fs.statSync(draft.file).size} bytes, uncapped`);
  }, 900_000);
});

describe('REQ-TECH-95: a final over VIDEO_MAX_BYTES is refused before it is delivered (the render tool)', () => {
  const B = 10, PER_SECOND = 300;
  const ENV: Record<string, string> = { ...CREDITS_ENV, RENDER_BLOCK_SECONDS: String(B), RENDER_USD_MICROS_PER_SECOND: String(PER_SECOND), LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15' };
  const BLOCK = expectedMicroCredits(B * PER_SECOND, Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS));
  const RECORD = { film: '/x/film/film.js', filmHash: 'h'.repeat(64), frames: 90, fps: 30, width: 1080, height: 1920, seconds: 3, renderer: 'fake', browser: 'fake', mode: 'swiftshader', image: 'fake', sha256: '' };
  const driver = (): DriverResult => ({ ok: true, sync: { ok: true, fps: 30, toleranceMs: 100, beats: [], failures: [], cuts: [] }, record: RECORD, draftChecks: [] });
  const probe = (fps: number, scale: number): ProbeResult => {
    const samples = [];
    for (let i = 0; i / fps < 3 - 1e-9; i++) {
      const t = i / fps;
      samples.push({ t, shot: 'one', drawn: t < 1, geometry: [], things: [], letters: t < 1 ? [{ kind: 'hook', text: 'HOOK', box: [0, 0, 10, 10] as [number, number, number, number] }] : [] });
    }
    return { film: '/x/film/film.js', end: 3, scale, frame: { width: 1080 * scale, height: 1920 * scale }, renderer: 'fake', filmHash: null, samples } as ProbeResult;
  };
  let t: LedgerTestDb;
  let final: string, draft: string;
  beforeAll(async () => {
    t = await createLedgerTestDb('reqtech95');
    draft = makeVideo(path.join(dir, 'good.mp4'), 'good');
    final = path.join(dir, 'good-final.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', draft, '-vf', 'scale=1080:1920:flags=bicubic,fps=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', final]);
  });
  afterAll(async () => { await t?.drop(); });

  function workspace(): string {
    const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify([{ w: 'One.', s: 0.1, e: 0.5 }]));
    return ws;
  }
  function tool(video: string, fps: number, scale: number, env: Record<string, string>) {
    const clock = new FakeClock();
    const proc = fakeProcess(clock, 15_000, (job: RenderJob) => {
      const f = path.join(job.outDir, 'out.mp4');
      fs.copyFileSync(video, f);
      return { driver: driver(), file: f, sha256: createHash('sha256').update(fs.readFileSync(f)).digest('hex'), probe: probe(fps, scale), unsandboxed: false };
    });
    const r = new RenderTool({ db: t.pool, env: { ...ENV, ...env }, clock, startProcess: (job) => proc(job) });
    return async (req: RenderRequest) => {
      const p = r.render(req);
      let done = false;
      void p.finally(() => { done = true; });
      while (!done) { await clock.advance(1000, 250); await new Promise((res) => setTimeout(res, 2)); }
      return p;
    };
  }

  it('VIDEO_MAX_BYTES is read by the render tool when set (lib/projects\' limit on a stored video), and not required', () => {
    expect(readRenderConfig(ENV).videoMaxBytes).toBeNull();
    expect(readRenderConfig({ ...ENV, VIDEO_MAX_BYTES: '52428800' }).videoMaxBytes).toBe(52_428_800);
    expect(() => readRenderConfig({ ...ENV, VIDEO_MAX_BYTES: 'big' })).toThrow(/VIDEO_MAX_BYTES/);
  });

  it('a final larger than VIDEO_MAX_BYTES: refused, not in renders/, its size told, its rendering time charged and said to be', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 1000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const size = fs.statSync(final).size;
    const limit = size - 1;
    const ws = workspace();
    const before = await balance(t.pool, creatorId);
    const render = tool(final, 30, 1, { VIDEO_MAX_BYTES: String(limit) });
    const r = await render({ kind: 'final', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: [{ shot: 'one', word: 0 }], signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: false, refused: 'technical', costMicroCredits: 2 * BLOCK });
    if (r.ok || r.refused !== 'technical') throw new Error('unreachable');
    expect(r.faults.map((f) => f.check)).toEqual(['file_too_large']);
    expect(r.faults[0].message).toContain(`the final is ${size} bytes`);
    expect(r.faults[0].message).toContain(`more than the ${limit} bytes`);
    expect(r.faults[0].message).toMatch(/not kept and cannot be delivered/);
    expect(r.faults[0].message).toMatch(/rendering time was charged/);
    expect(await balance(t.pool, creatorId)).toBe(before - 2 * BLOCK);
    expect(fs.existsSync(path.join(ws, 'renders', 'final.mp4'))).toBe(false);

    // at the limit exactly: kept
    const ok = await tool(final, 30, 1, { VIDEO_MAX_BYTES: String(size) })({ kind: 'final', projectId: randomUUID(), creatorId, turnId: 'turn-2', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: [{ shot: 'one', word: 0 }], signal: new AbortController().signal });
    expect(ok).toMatchObject({ ok: true, mp4Path: 'renders/final.mp4', bytes: size });
  });

  it('a draft is not affected: the same limit does not refuse a larger draft', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 1000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const ws = workspace();
    const r = await tool(draft, 15, 0.5, { VIDEO_MAX_BYTES: '1000' })({ kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: [{ shot: 'one', word: 0 }], signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, mp4Path: 'renders/draft.mp4' });
  });
});
