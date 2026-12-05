// Fix of fault 2 of docs/verification/day2-2026-12-05.md section 2.2 ("two jobs on one card kill each other, and the
// innocent one's customer pays"), the render side:
//
//   1. lib/render/slots.ts: at most one render per graphics card and RENDER_MAX_CONCURRENT in all (REQ-TECH-89); the
//      others wait in the order they asked, bounded by a time limit and the turn's signal;
//   2. the render tool takes its slot BEFORE its block clock starts: a render that waits is not charged for the wait;
//   3. CHANGED in the render-charging fix round (docs/handover/fix-render-charging.md): the automatic refund is gone
//      (DECISIONS-PENDING 72, REQ-PROD-58). A render the host stopped is charged whether or not the cause is provable
//      against the film; the team is told (tests/render-fix-charging.spec.ts has the alert and the record).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits, balance } from '../lib/credits';
import { RenderTool, type Rendered, type RenderJob } from '../lib/render';
import { RenderSlots, SlotWaitError } from '../lib/render/slots';
import { readRenderConfig } from '../lib/render/config';
import type { RenderRequest } from '../lib/runner';
import type { ContainerLimits, JobContainer, RunResult, WorkerHost } from '../lib/host';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('render slots', () => {
  it('one render per card: a second on the same card waits until the first is released', async () => {
    const s = new RenderSlots();
    const a = await s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 });
    let bGot = false;
    const b = s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 }).then((r) => { bGot = true; return r; });
    await sleep(100);
    expect(bGot).toBe(false);
    expect(s.running).toBe(1);
    a();
    (await b)();
    expect(bGot).toBe(true);
    // another card does not wait
    const x = await s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 });
    const y = await s.acquire({ cards: ['1'], max: 10, maxWaitMs: 300 });
    expect(s.running).toBe(2);
    x(); y();
  });

  it('strict order, every card, the limit in all, and a release given twice counts once', async () => {
    const s = new RenderSlots();
    const order: string[] = [];
    const a = await s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 });
    const b = s.acquire({ cards: ['*'], max: 10, maxWaitMs: 5000 }).then((r) => { order.push('b'); return r; });
    const c = s.acquire({ cards: [], max: 10, maxWaitMs: 5000 }).then((r) => { order.push('c'); return r; });
    await sleep(50);
    expect(order).toEqual([]);           // b waits for card 0; c (no card) waits behind b
    expect(s.waiting).toBe(2);
    a(); a();
    const rb = await b; const rc = await c;
    expect(order).toEqual(['b', 'c']);
    expect(s.running).toBe(2);
    rb(); rc();
    // the limit in all: max 1, no card
    const x = await s.acquire({ cards: [], max: 1, maxWaitMs: 5000 });
    let yGot = false;
    const y = s.acquire({ cards: [], max: 1, maxWaitMs: 5000 }).then((r) => { yGot = true; return r; });
    await sleep(50);
    expect(yGot).toBe(false);
    x();
    (await y)();
    expect(s.running).toBe(0);
  });

  it('a wait past its limit, or a turn stopped while waiting: refused, and the next in line goes ahead', async () => {
    const s = new RenderSlots();
    const a = await s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 });
    const t0 = Date.now();
    await expect(s.acquire({ cards: ['0'], max: 10, maxWaitMs: 300 })).rejects.toMatchObject({ reason: 'timeout' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    const ac = new AbortController();
    const stopped = s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000, signal: ac.signal });
    const next = s.acquire({ cards: ['1'], max: 10, maxWaitMs: 5000 });
    ac.abort();
    await expect(stopped).rejects.toBeInstanceOf(SlotWaitError);
    (await next)();                      // no longer held back by the one that left
    a();
    expect(s.waiting).toBe(0);
  });

  it('RENDER_MAX_CONCURRENT: optional, a whole number from 1', () => {
    const base = { RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '1', LOOK_MAX_FRAMES: '3' };
    expect(readRenderConfig(base).maxConcurrent).toBeNull();
    expect(readRenderConfig({ ...base, RENDER_MAX_CONCURRENT: '2' }).maxConcurrent).toBe(2);
    expect(() => readRenderConfig({ ...base, RENDER_MAX_CONCURRENT: '0' })).toThrow(/RENDER_MAX_CONCURRENT/);
  });
});

const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];
/** Test values only. A block costs $0.003 (6 credits at 500 micros a credit). */
const ENV: Record<string, string> = { ...CREDITS_ENV, RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '300', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15' };
const GPU_ENV = { ...ENV, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:no-such-gpu-image', RENDER_GPU_DEVICES: '0' };

describe('the render tool with its slots and the host\'s verdict', () => {
  let t: LedgerTestDb;
  let dir: string;
  beforeAll(async () => { t = await createLedgerTestDb('renderfixd2'); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-render-fixd2-')); });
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
  const request = (ws: string, creatorId: string): RenderRequest => ({ kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: BEATS, signal: new AbortController().signal });
  const rendererEntries = async (creatorId: string) => (await t.pool.query(`select kind, micro_credits::bigint as m, idempotency_key as k, created_at from credit_entries where creator_id = $1 and kind in ('renderer', 'refund') order by id`, [creatorId])).rows;

  it('two renders on one card at once: the second starts (and is first charged) only after the first ended; its wait is not charged', async () => {
    const { creatorId, ws } = await setup();
    const spans: { start: number; end: number }[] = [];
    const proc = (_job: RenderJob) => {
      const span = { start: Date.now(), end: 0 };
      spans.push(span);
      const done = sleep(600).then((): Rendered => { span.end = Date.now(); return { driver: { ok: false, code: 'test', message: 'a stand-in render that draws nothing' } as never, file: null, sha256: null, probe: null, unsandboxed: false }; });
      return { done, stop: async () => {} };
    };
    const tool = new RenderTool({ db: t.pool, env: GPU_ENV, startProcess: proc });
    const infos: { waitedMs: number; blocks: number }[] = [];
    const tool2 = new RenderTool({ db: t.pool, env: GPU_ENV, startProcess: proc, onRendered: (i) => infos.push(i) });
    const [a, b] = await Promise.all([tool.render(request(ws, creatorId)), tool2.render(request(ws, creatorId))]);
    expect([a.ok, b.ok]).toEqual([false, false]);
    expect(spans).toHaveLength(2);
    expect(spans[1].start).toBeGreaterThanOrEqual(spans[0].end);
    const rows = await rendererEntries(creatorId);
    expect(rows.map((x) => x.kind)).toEqual(['renderer', 'renderer']);   // one block each, the wait not charged
    expect(new Date(rows[1].created_at).getTime()).toBeGreaterThanOrEqual(spans[0].end - 50);
    expect(infos[0].waitedMs).toBeGreaterThanOrEqual(500);
    expect(infos[0].blocks).toBe(1);
  });

  // A stand-in host: the container's driver run is where the watchdog acts (it kills Chrome's GPU process: the driver
  // ends with no result), marking the container `hostCaused` (not the film's fault) or not.
  function hostThatStops(jobAtFault: boolean): WorkerHost & { started: number } {
    const h = {
      kind: 'stand-in', started: 0,
      async start(): Promise<JobContainer> {
        h.started += 1;
        const notes: string[] = [];
        let caused = false;
        const limits: ContainerLimits = { cpus: 1, memoryMb: 1024, pids: 64, workDiskMb: 64, workFiles: 1000, tmpDiskMb: 64, shmMb: 64, maxSeconds: 600 };
        const c: JobContainer = {
          jobId: 'x', name: 'vf-fixd2-standin', workDir: '/app/job', limits,
          get notes() { return notes; },
          get hostCaused() { return caused; },
          async copyIn() {},
          async run(): Promise<RunResult> {
            notes.push(jobAtFault ? 'the graphics card\'s free memory fell to 20 MiB; its processes held the most of the card: killed' : 'the graphics card\'s free memory fell to 20 MiB; the most of the card was held by processes that are not this job\'s: killed');
            caused = !jobAtFault;
            return { exitCode: 137, stdout: '', stderr: 'Killed', timedOut: false, outputTruncated: false, durationMs: 5 };
          },
          async copyOut() { throw new Error('unused'); },
          async copyOutTo() { throw new Error('unused'); },
          async destroy() {},
        };
        return c;
      },
    };
    return h;
  }

  // Was: "what it paid is given back, the reply says so and costs 0" (the automatic refund, removed: decision 72).
  it('the host stopped the render through no fault of the film: it is charged all the same, nothing given back; the cause is recorded as not the film\'s', async () => {
    const { creatorId, ws } = await setup();
    const before = await balance(t.pool, creatorId, { env: ENV });
    const infos: { stoppedByHost: boolean; atFault: boolean | null }[] = [];
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host: hostThatStops(false), onRendered: (i) => infos.push(i) });
    const r = await tool.render(request(ws, creatorId));
    expect(r.ok).toBe(false);
    expect(r.costMicroCredits).toBeGreaterThan(0);
    expect((r as { message: string }).message).toMatch(/not this job's.*What ran was charged; ViralFarm's team has been told/);
    expect(await balance(t.pool, creatorId, { env: ENV })).toBe(before - r.costMicroCredits);
    expect((await rendererEntries(creatorId)).map((x) => x.kind)).toEqual(['renderer']);
    expect(infos[0]).toMatchObject({ stoppedByHost: true, atFault: false });
  });

  it('the host stopped the render for what the film did (its processes held the card): it is paid, nothing given back', async () => {
    const { creatorId, ws } = await setup();
    const before = await balance(t.pool, creatorId, { env: ENV });
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host: hostThatStops(true) });
    const r = await tool.render(request(ws, creatorId));
    expect(r.ok).toBe(false);
    expect(r.costMicroCredits).toBeGreaterThan(0);
    expect((r as { message: string }).message).not.toMatch(/given back/);
    expect((r as { message: string }).message).toMatch(/What ran was charged/);
    expect(await balance(t.pool, creatorId, { env: ENV })).toBe(before - r.costMicroCredits);
    expect((await rendererEntries(creatorId)).map((x) => x.kind)).toEqual(['renderer']);
  });
});
