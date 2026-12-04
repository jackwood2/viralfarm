// Verifier's attacks on lib/render's block clock and its charges (REQ-PROD-61 renderer half, REQ-PROD-62, REQ-PROD-58:
// "ViralFarm absorbs no provider cost"). No Docker: the render process is the tool's own test seam (`startProcess`),
// running on the real monotonic clock or on a FakeClock; charges go through lib/credits on Postgres.
//
// The claim attacked (lib/render/README.md, "What one render guarantees" 2 and blocks.ts): "A render that finishes is
// charged exactly ceil(running time / block) blocks", and the one admitted gap "the render ran for one database round
// trip ... into a block nobody paid for".
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { runInBlocks, RenderTool, type BlockCharge, type DriverResult, type Rendered, type RenderJob, type RunningRender } from '../lib/render';
import type { ProbeResult } from '../lib/pipeline/probe';
import type { RenderRequest } from '../lib/runner';
import { createLedgerTestDb, ENV as CREDITS_ENV, expectedMicroCredits, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { FakeClock, fakeProcess, makeVideo, settle, type FakeProcessLog } from './helpers/render-fixtures';

const B = 1;              // RENDER_BLOCK_SECONDS for the real-clock tests (the smallest the setting allows)
const PER_SECOND = 300;
const ENV: Record<string, string> = {
  ...CREDITS_ENV, RENDER_BLOCK_SECONDS: String(B), RENDER_USD_MICROS_PER_SECOND: String(PER_SECOND), LOOK_MAX_FRAMES: '3',
  MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15',
};
const BLOCK_MICRO = expectedMicroCredits(B * PER_SECOND, Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS));

// ---------------------------------------------------------------------------------------------------
// 1. runInBlocks alone, on a FakeClock
// ---------------------------------------------------------------------------------------------------

describe('runInBlocks: blocks charged against the running time', () => {
  it('FAULT (medium): a block charge that takes longer than a block (a slow database) leaves the blocks run meanwhile uncharged: a 100 s render with 10 s blocks is charged 5 blocks, not 10', async () => {
    const clock = new FakeClock();
    const charged: number[] = [];
    const run = runInBlocks<Rendered>({
      blockMs: 10_000, clock,
      // block 1 at once; every later charge takes 25 s of the clock (a lock wait, a saturated pool, a failover)
      charge: async (n): Promise<BlockCharge> => { if (n > 1) await clock.sleep(25_000).promise; charged.push(n); return { ok: true, microCredits: 1 }; },
      start: () => fakeProcess(clock, 100_000, () => ({}) as Rendered)({} as RenderJob),
    });
    await settle();
    await clock.advance(200_000, 500);
    const out = await run;
    expect(out.kind).toBe('done');
    expect(out.runningMs).toBeCloseTo(100_000, -3);
    // the README's own promise: exactly ceil(running time / block)
    expect(out.blocks, `charged ${charged.join(',')} for ${out.runningMs} ms`).toBe(Math.ceil(out.runningMs / 10_000));
  });

  it('FAULT (low): the control plane stalled past several boundaries (the clock jumps 35 s in one step, an event loop blocked that long): a 33 s render with 10 s blocks is charged 2 blocks, not 4; the blocks missed while the loop was blocked are never charged when the render ends (REQ-PROD-58, REQ-PROD-61)', async () => {
    const clock = new FakeClock();
    const run = runInBlocks<Rendered>({ blockMs: 10_000, clock, charge: async () => ({ ok: true, microCredits: 1 }), start: () => fakeProcess(clock, 33_000, () => ({}) as Rendered)({} as RenderJob) });
    await settle();
    await clock.advance(35_000, 35_000);   // one step: every due wait resolves at once, as after a blocked event loop
    await clock.advance(30_000, 500);
    const out = await run;
    expect(out.kind).toBe('done');
    expect(out.blocks, `runningMs ${out.runningMs}`).toBe(Math.ceil(out.runningMs / 10_000));
  });

  // Judged and rewritten by the fix-rounds pass (fork R, docs/verification/fix-rounds-2026-12-04.md). As first written
  // this was a FAULT (low) with two halves. The "late" half could not show what its title said: the fake process ends
  // when the fake clock reaches it, so with one 10.5 s step it ENDED at 10.5 s (its own log: ranMs 10500) and two blocks
  // were right. The tie half holds and is kept, as a RISK: the README's "a render that ends exactly on a boundary is not
  // charged the next block" is false (the boundary's timer wins the race by microtask order), but an exact tie between a
  // real process's exit and a millisecond timer does not happen on a real clock, and the cost is one block.
  it('RISK: a render that ends exactly on a boundary IS charged the next block (the README says it is not): the boundary\'s wait settles before the render\'s end is seen; one block, at an exact tie only', async () => {
    const clock = new FakeClock();
    const log: FakeProcessLog[] = [];
    const run = runInBlocks<Rendered>({ blockMs: 10_000, clock, charge: async () => ({ ok: true, microCredits: 1 }), start: () => fakeProcess(clock, 10_000, () => ({}) as Rendered, log)({} as RenderJob) });
    await settle();
    await clock.advance(10_000, 10_000);
    await clock.advance(30_000, 500);
    const out = await run;
    expect({ blocks: out.blocks, ranMs: log[0].endedAt! - log[0].started }).toEqual({ blocks: 2, ranMs: 10_000 });
  });

  it('RISK: a 0-length render is charged one block (block 1 is paid before it starts); 1,000 blocks in a row are each charged once, in order, with no gap', async () => {
    {
      const clock = new FakeClock();
      const run = runInBlocks<Rendered>({ blockMs: 10_000, clock, charge: async () => ({ ok: true, microCredits: 1 }), start: () => fakeProcess(clock, 0, () => ({}) as Rendered)({} as RenderJob) });
      await settle();
      await clock.advance(30_000, 500);
      expect(await run).toMatchObject({ kind: 'done', blocks: 1, costMicroCredits: 1 });
    }
    const clock = new FakeClock();
    const seen: number[] = [];
    const run = runInBlocks<Rendered>({ blockMs: 1_000, clock, charge: async (n) => { seen.push(n); return { ok: true, microCredits: 1 }; }, start: () => fakeProcess(clock, 999_500, () => ({}) as Rendered)({} as RenderJob) });
    await settle();
    await clock.advance(1_001_000, 250);
    const out = await run;
    expect(out).toMatchObject({ kind: 'done', blocks: 1000 });
    expect(seen).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
  });
});

// ---------------------------------------------------------------------------------------------------
// 2. The render tool on Postgres, on the real clock
// ---------------------------------------------------------------------------------------------------

const RECORD = { film: '/x/film/film.js', filmHash: 'h'.repeat(64), frames: 45, fps: 15, width: 540, height: 960, seconds: 3, renderer: 'fake', browser: 'fake', mode: 'swiftshader', image: 'fake', sha256: '' };
const okDriver = (): DriverResult => ({ ok: true, sync: { ok: true, fps: 15, toleranceMs: 100, beats: [], failures: [], cuts: [] }, record: RECORD, draftChecks: [] });
function fakeProbe(): ProbeResult {
  const samples = [];
  for (let i = 0; i / 15 < 3 - 1e-9; i++) {
    const t = i / 15;
    samples.push({ t, shot: t < 1 ? 'hook' : t < 2 ? 'rise' : 'land', drawn: t < 1, geometry: [], things: [{ name: 'you', frac: 1, box: [300, 500, 700, 1000] as [number, number, number, number], size: 500, min: 240, safe: true, big: true, ok: true }], letters: t < 1 ? [{ kind: 'hook', text: 'YOU JUMP', box: [0, 0, 10, 10] }] : [] });
  }
  return { film: '/x/film/film.js', end: 3, scale: 0.5, frame: { width: 540, height: 960 }, renderer: 'fake', filmHash: null, samples };
}
const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];

/** A render process on the real clock: ends after `runMs`, records when it was stopped or ended. */
function realProcess(runMs: number, video: string, log: { started: number; stoppedAt: number | null; endedAt: number | null }[], onStart?: () => void) {
  return (job: RenderJob): RunningRender<Rendered> => {
    const entry = { started: performance.now(), stoppedAt: null as number | null, endedAt: null as number | null };
    log.push(entry);
    onStart?.();
    let reject!: (e: unknown) => void;
    let timer: NodeJS.Timeout;
    const done = new Promise<Rendered>((res, rej) => {
      reject = rej;
      timer = setTimeout(() => {
        entry.endedAt = performance.now();
        const f = path.join(job.outDir, 'out.mp4');
        fs.copyFileSync(video, f);
        res({ driver: okDriver(), file: f, sha256: createHash('sha256').update(fs.readFileSync(f)).digest('hex'), probe: fakeProbe(), unsandboxed: false });
      }, runMs);
    });
    return { done, stop: async () => { clearTimeout(timer); entry.stoppedAt = performance.now(); reject(new Error('stopped')); } };
  };
}

describe('the render tool on Postgres: what a slow or missing database does to the renderer\'s bill', () => {
  let t: LedgerTestDb;
  let dir: string;
  let good: string;
  beforeAll(async () => {
    t = await createLedgerTestDb('rvtblocks');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-rvt-blocks-'));
    good = makeVideo(path.join(dir, 'good.mp4'), 'good');
  });
  afterAll(async () => { await t?.drop(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  async function creator(microCredits: number) {
    const { creatorId } = await newCreator(t.pool);
    if (microCredits > 0) await purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    return creatorId;
  }
  function workspace(): string {
    const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(WORDS));
    return ws;
  }
  const request = (ws: string, creatorId: string): RenderRequest => ({ kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: BEATS, signal: new AbortController().signal });
  const rendererEntries = async (creatorId: string) => Number((await t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'renderer'`, [creatorId])).rows[0].n);

  /** Holds the creator's credit lock (as a concurrent charge, a month's start or a slow database would) for `ms`. */
  async function holdCreatorLock(creatorId: string, ms: number): Promise<void> {
    const c = await t.connect();
    await c.query('begin');
    const r = await c.query('select 1 from credit_accounts where creator_id = $1 for update', [creatorId]);
    expect(r.rowCount).toBe(1);
    await new Promise<void>((res) => setTimeout(async () => { await c.query('commit'); await c.end(); res(); }, ms));
  }

  it('FAULT (medium): the database slow at a boundary (the creator\'s lock held 5 s): a 4.2 s render with 1 s blocks is charged 2 blocks, not 5; the blocks run meanwhile are never charged', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const log: { started: number; stoppedAt: number | null; endedAt: number | null }[] = [];
    let released: Promise<void> | null = null;
    const tool = new RenderTool({
      db: t.pool, env: ENV,
      startProcess: (job) => {
        const p = realProcess(4_200, good, log)(job);
        // block 1 is paid; the lock is taken now and held past the render's end
        released = holdCreatorLock(creatorId, 5_000).then((x) => x);  // resolves when the lock is released
        return p;
      },
    });
    const r = await tool.render(request(workspace(), creatorId));
    await released;
    const ran = log[0].endedAt! - log[0].started;
    expect(r.ok).toBe(true);
    const n = await rendererEntries(creatorId);
    expect(n, `ran ${Math.round(ran)} ms, ${n} block(s) charged`).toBe(Math.ceil(ran / (B * 1000)));
  }, 30_000);

  it('FAULT (low): the database slow at a boundary, then the charge refused: the render ran 2 s past its paid block, for as long as the charge waited, not "one database round trip" (README); nothing bounds how long a block\'s charge may wait while the render runs on unpaid (REQ-PROD-58, REQ-PROD-61)', async () => {
    const creatorId = await creator(BLOCK_MICRO);   // exactly one block
    const log: { started: number; stoppedAt: number | null; endedAt: number | null }[] = [];
    let released: Promise<void> | null = null;
    const tool = new RenderTool({
      db: t.pool, env: ENV,
      startProcess: (job) => { const p = realProcess(10_000, good, log)(job); released = holdCreatorLock(creatorId, 3_000); return p; },
    });
    const r = await tool.render(request(workspace(), creatorId));
    await released;
    expect(r).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: BLOCK_MICRO });
    const until = (log[0].stoppedAt ?? log[0].endedAt)! - log[0].started;
    const unpaidMs = until - B * 1000;
    // README: "the render ran for one database round trip and the stop into a block nobody paid for"
    expect(unpaidMs, `ran ${Math.round(unpaidMs)} ms into block 2, unpaid`).toBeLessThan(250);
  }, 30_000);

  it('RISK (measured): with an idle local database, a refused block leaves a few milliseconds unpaid (the round trip), not counting the box\'s own stop', async () => {
    const unpaid: number[] = [];
    for (let i = 0; i < 12; i++) {
      const creatorId = await creator(BLOCK_MICRO);
      const log: { started: number; stoppedAt: number | null; endedAt: number | null }[] = [];
      const tool = new RenderTool({ db: t.pool, env: ENV, startProcess: (job) => realProcess(5_000, good, log)(job) });
      const r = await tool.render(request(workspace(), creatorId));
      expect(r).toMatchObject({ ok: false, refused: 'credits' });
      unpaid.push(log[0].stoppedAt! - log[0].started - B * 1000);
    }
    unpaid.sort((a, b) => a - b);
    console.log(`[render-verify] unpaid ms into the refused block, idle local Postgres: median ${unpaid[6].toFixed(1)}, max ${unpaid[11].toFixed(1)} (${unpaid.map((x) => x.toFixed(1)).join(', ')})`);
    expect(unpaid[11]).toBeLessThan(250);
  }, 60_000);

  it('RISK: the database refusing connections at a boundary: the render stops at once with the paid block kept, and the agent is told "failed" (not a pause); a retry starts a new render from block 1', async () => {
    // a TCP relay to Postgres that can be cut, standing in for a database that went down
    const target = new URL(t.url);
    const sockets = new Set<net.Socket>();
    const relay = net.createServer((client) => {
      const up = net.connect(Number(target.port || 5432), target.hostname);
      sockets.add(client); sockets.add(up);
      client.pipe(up); up.pipe(client);
      const end = () => { client.destroy(); up.destroy(); };
      client.on('error', end); up.on('error', end); client.on('close', end); up.on('close', end);
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', () => r()));
    const port = (relay.address() as net.AddressInfo).port;
    const u = new URL(t.url); u.hostname = '127.0.0.1'; u.port = String(port);
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    pool.on('error', () => { /* an idle client cut by the relay */ });
    try {
      const creatorId = await creator(1000 * 1_000_000);
      const log: { started: number; stoppedAt: number | null; endedAt: number | null }[] = [];
      const tool = new RenderTool({
        db: pool, env: ENV,
        startProcess: (job) => {
          const p = realProcess(5_000, good, log)(job);
          setTimeout(() => { relay.close(); for (const s of sockets) s.destroy(); }, 300);   // down from 0.3 s
          return p;
        },
      });
      const r = await tool.render(request(workspace(), creatorId));
      expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: BLOCK_MICRO });
      const until = log[0].stoppedAt! - log[0].started;
      console.log(`[render-verify] database down: the render stopped ${Math.round(until - 1000)} ms after its paid block ended; message: ${(r as { message: string }).message.slice(0, 200)}`);
      expect(until - 1000).toBeLessThan(1000);
      expect(await rendererEntries(creatorId)).toBe(1);
    } finally {
      await pool.end().catch(() => {});
      relay.close();
    }
  }, 30_000);
});
