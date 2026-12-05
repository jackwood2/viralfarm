// Fix round 6 (docs/handover/fix-render-6.md), the render tool's own parts not covered by the Verifier's tests:
//
//   1. runInBlocks' box (`open` / `release`, F4): a box that cannot start costs nothing and nothing is charged; block 1
//      refused removes the box and starts nothing; the box's start counts as running time.
//   2. A draft and its final are drawn by the same kind of renderer (F5): a final whose workspace draft names another
//      render mode is refused before anything is charged; a final drawn by another renderer than its draft (the same
//      mode) is compared with it, and the difference is named in a report.
//   3. The driver (lib/render/driver.ts) exits as soon as it has printed its result, even with something left open
//      (F3): run here in plain node, with a server left listening.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { DRIVER_SCRIPT, RenderTool, runInBlocks, type DriverResult, type Rendered, type RenderJob } from '../lib/render';
import type { ProbeResult } from '../lib/pipeline/probe';
import type { RenderRequest } from '../lib/runner';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { FakeClock, fakeProcess, makeVideo, settle } from './helpers/render-fixtures';

describe('the box is opened before block 1 (F4)', () => {
  it('a box that cannot start: failed, nothing charged, the render never starts', async () => {
    const charged: number[] = [];
    let started = false;
    const out = await runInBlocks<Rendered>({ blockMs: 1000, clock: new FakeClock(), open: async () => { throw new Error('[gpu-unavailable] no card'); }, charge: async (n) => { charged.push(n); return { ok: true, microCredits: 1 }; }, start: () => { started = true; throw new Error('unreachable'); } });
    expect(out).toMatchObject({ kind: 'failed', blocks: 0, costMicroCredits: 0 });
    expect(String((out as { error: Error }).error.message)).toMatch(/no card/);
    expect({ charged, started }).toEqual({ charged: [], started: false });
  });

  it('block 1 refused: the box is released, nothing starts; a throw in the charge releases it too', async () => {
    for (const charge of [async () => ({ ok: false as const, message: 'no credits' }), async (): Promise<never> => { throw new Error('db down'); }]) {
      const events: string[] = [];
      const out = await runInBlocks<Rendered>({ blockMs: 1000, clock: new FakeClock(), open: async () => { events.push('open'); }, release: async () => { events.push('release'); }, charge, start: () => { events.push('start'); throw new Error('unreachable'); } });
      expect(out.blocks).toBe(0);
      expect(events).toEqual(['open', 'release']);
    }
  });

  it('the box\'s start is running time: a box that took 2.5 s to start and a 0.4 s render are charged 3 blocks of 1 s', async () => {
    const clock = new FakeClock();
    const charged: number[] = [];
    const run = runInBlocks<Rendered>({ blockMs: 1000, clock, open: () => clock.sleep(2500).promise, charge: async (n) => { charged.push(n); return { ok: true, microCredits: 1 }; }, start: () => fakeProcess(clock, 400, () => ({}) as Rendered)({} as RenderJob) });
    await settle();
    await clock.advance(5000, 100);
    const out = await run;
    expect(out).toMatchObject({ kind: 'done', blocks: 3 });
    expect(out.runningMs).toBeCloseTo(2900, -2);
    expect(charged).toEqual([1, 2, 3]);
  });
});

const RECORD = { film: '/x/film/film.js', filmHash: 'h'.repeat(64), frames: 45, fps: 15, width: 540, height: 960, seconds: 3, renderer: 'ANGLE (card A, driver 1)', browser: 'fake', mode: 'gpu', image: 'fake', sha256: '' };
const okDriver = (renderer: string): DriverResult => ({ ok: true, sync: { ok: true, fps: 15, toleranceMs: 100, beats: [], failures: [], cuts: [] }, record: { ...RECORD, renderer }, draftChecks: [] });
function fakeProbe(fps: number): ProbeResult {
  const samples = [];
  for (let i = 0; i / fps < 3 - 1e-9; i++) {
    const t = i / fps;
    samples.push({ t, shot: t < 1 ? 'hook' : t < 2 ? 'rise' : 'land', drawn: t < 1, geometry: [], things: [{ name: 'you', frac: 1, box: [300, 500, 700, 1000] as [number, number, number, number], size: 500, min: 240, safe: true, big: true, ok: true }], letters: t < 1 ? [{ kind: 'hook', text: 'YOU JUMP', box: [0, 0, 10, 10] }] : [] });
  }
  return { film: '/x/film/film.js', end: 3, scale: 0.5, frame: { width: 540, height: 960 }, renderer: 'fake', filmHash: null, samples };
}
const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];
const ENV: Record<string, string> = { ...CREDITS_ENV, RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '300', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15' };

describe('a draft and its final, and their renderers (F5)', () => {
  let t: LedgerTestDb;
  let dir: string;
  const media: Record<string, string> = {};
  beforeAll(async () => {
    t = await createLedgerTestDb('renderfix6');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-render-fix6-'));
    media.good = makeVideo(path.join(dir, 'good.mp4'), 'good');
    media.final = path.join(dir, 'final.mp4');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', media.good, '-vf', 'scale=1080:1920:flags=bicubic,fps=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', media.final]);
  });
  afterAll(async () => { await t?.drop(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  async function setup() {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 1000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(WORDS));
    return { creatorId, ws };
  }
  const request = (ws: string, creatorId: string, kind: 'draft' | 'final'): RenderRequest => ({ kind, projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: BEATS, signal: new AbortController().signal });
  function tool(video: string, renderer: string, fps: number, env: Record<string, string> = {}) {
    const clock = new FakeClock();
    const proc = fakeProcess(clock, 1000, (job) => {
      const f = path.join(job.outDir, 'out.mp4');
      fs.copyFileSync(video, f);
      return { driver: okDriver(renderer), file: f, sha256: createHash('sha256').update(fs.readFileSync(f)).digest('hex'), probe: fakeProbe(fps), unsandboxed: env.RENDER_MODE === 'local-gpu-test-only' };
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
  const entries = async (creatorId: string) => Number((await t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'renderer'`, [creatorId])).rows[0].n);

  it('a final whose draft was drawn in another render mode is refused before anything is charged', async () => {
    const { creatorId, ws } = await setup();
    expect((await tool(media.good, 'ANGLE (card A, driver 1)', 15)(request(ws, creatorId, 'draft'))).ok).toBe(true);   // sandbox
    const before = await entries(creatorId);
    const r = await tool(media.final, 'ANGLE (card A, driver 1)', 30, { RENDER_MODE: 'local-gpu-test-only' })(request(ws, creatorId, 'final'));
    expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
    expect((r as { message: string }).message).toMatch(/drawn in render mode "sandbox".*render the draft again/);
    expect(await entries(creatorId)).toBe(before);
    // the draft again in the final's mode: the final goes ahead
    expect((await tool(media.good, 'ANGLE (card A, driver 1)', 15, { RENDER_MODE: 'local-gpu-test-only' })(request(ws, creatorId, 'draft'))).ok).toBe(true);
    expect((await tool(media.final, 'ANGLE (card A, driver 1)', 30, { RENDER_MODE: 'local-gpu-test-only' })(request(ws, creatorId, 'final'))).ok).toBe(true);
  });

  it('the draft\'s renderer is recorded with it; a final drawn by another renderer is compared and the difference named', async () => {
    const { creatorId, ws } = await setup();
    expect((await tool(media.good, 'ANGLE (card A, driver 1)', 15)(request(ws, creatorId, 'draft'))).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'renders', 'draft.json'), 'utf8'))).toMatchObject({ renderer: 'ANGLE (card A, driver 1)', mode: 'sandbox' });
    const same = await tool(media.final, 'ANGLE (card A, driver 1)', 30)(request(ws, creatorId, 'final'));
    if (!same.ok) throw new Error((same as { message: string }).message);
    expect(same.reports.map((x) => x.check)).not.toContain('draft_renderer_differs');
    const other = await tool(media.final, 'ANGLE (card B, driver 2)', 30)(request(ws, creatorId, 'final'));
    if (!other.ok) throw new Error((other as { message: string }).message);
    const rep = other.reports.find((x) => x.check === 'draft_renderer_differs');
    expect(rep?.message).toMatch(/card A, driver 1.*card B, driver 2/);
  });
});

describe('the driver exits once it has said its result (F3)', () => {
  it('a spec it cannot read, or a worker that throws with a server left open: VF_RESULT, then exit within 3 s', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-', path.join(os.tmpdir(), `no-such-spec-${randomUUID()}.json`)], { input: DRIVER_SCRIPT, encoding: 'utf8', timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/VF_RESULT \{"ok":false,"code":"error","message":"cannot read the spec/);
    // the worker's import throws after a server was left listening (what an image too old for the mode did)
    const leaky = DRIVER_SCRIPT.replace("const { renderFilm } = await import('/app/worker/plan.mjs');", "(await import('node:http')).createServer().listen(0); throw new Error('ENGINE_BROWSER must be chrome or swiftshader, not gpu');");
    expect(leaky).not.toBe(DRIVER_SCRIPT);
    const spec = path.join(os.tmpdir(), `spec-${randomUUID()}.json`);
    fs.writeFileSync(spec, '{}');
    try {
      const t0 = Date.now();
      const l = spawnSync(process.execPath, ['--input-type=module', '-', spec], { input: leaky, encoding: 'utf8', timeout: 20_000 });
      expect(l.signal, 'the driver did not exit by itself').toBeNull();
      expect(l.stdout).toMatch(/VF_RESULT \{"ok":false,"code":"error","message":"ENGINE_BROWSER must be/);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally { fs.rmSync(spec, { force: true }); }
  });
});
