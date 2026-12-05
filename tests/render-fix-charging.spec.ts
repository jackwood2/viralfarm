// Fix round "render charging" (docs/handover/fix-render-charging.md), lib/render and lib/commands:
//
//   1. NO AUTOMATIC REFUND (DECISIONS-PENDING 72, REQ-PROD-58): a render the host stopped (the card's watchdog, the
//      host's memory, Modal ending the Sandbox) is charged like any running time, whether or not the cause is provable
//      against the film; its record carries the cause and the team gets one alert naming the creator, the project, the
//      cause and the credits it cost (REQ-PROD-64: a person may give them back by hand). A container that never started
//      costs nothing (nothing was paid for), and the team is told. The same for the command container.
//   2. one render per card, '*' (every card) included (mutant L2); RENDER_GPU_DEVICES=all refused with several cards;
//   3. a host that gives each container its own card (Modal): up to RENDER_MAX_CONCURRENT at once, not one;
//   4. RENDER_MAX_CONCURRENT shared through Postgres: in order, across "processes", a crashed holder's slot comes back,
//      a waiter leaves cleanly when its turn stops or its creator cannot pay;
//   5. mutant K2: the production command factory wires the balance check (a slow charge the balance cannot pay ends
//      `credits`, not `error`).
// Local Postgres (a throwaway database with every migration); stand-in hosts; no Docker, no card, no Modal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits, balance } from '../lib/credits';
import { RenderTool, RenderSlots, SharedRenderSlots, SlotWaitError, type RenderInfo, type Rendered, type RenderJob } from '../lib/render';
import { commandSessions } from '../lib/commands';
import { CONTAINER_ALERTS, type ContainerLedger, type ContainerLimits, type JobContainer, type RunResult, type WorkerHost } from '../lib/host';
import type { RenderRequest } from '../lib/runner';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { FolderHost } from './helpers/commands-fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); roots.push(d); return d; };

let t: LedgerTestDb;
beforeAll(async () => { t = await createLedgerTestDb('renderfixch'); });
afterAll(async () => { await t?.drop(); for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];
/** Test values only. A block of 10 s costs $0.003 (6 credits at 500 micro-dollars a credit). */
const ENV: Record<string, string> = { ...CREDITS_ENV, RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '300', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15' };
const BLOCK = 6_000_000;

async function setup(credits = 1000) {
  const { creatorId } = await newCreator(t.pool);
  if (credits) await purchaseCredits(t.pool, { creatorId, microCredits: credits * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
  const ws = fs.mkdtempSync(path.join(tmp('vf-fixch-ws-'), 'ws-'));
  fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
  fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
  fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
  fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(WORDS));
  return { creatorId, ws, projectId: randomUUID() };
}
const request = (ws: string, creatorId: string, projectId: string, signal = new AbortController().signal): RenderRequest => ({ kind: 'draft', projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: BEATS, signal });
const entries = async (creatorId: string) => (await t.pool.query(`select kind, micro_credits::bigint as m, idempotency_key as k, created_at from credit_entries where creator_id = $1 and kind in ('renderer', 'refund') order by id`, [creatorId])).rows;
const alerts = async (creatorId: string) => (await t.pool.query(`select kind, detail from alerts where detail->>'creatorId' = $1 order by id`, [creatorId])).rows as { kind: string; detail: Record<string, unknown> }[];
const runs = async (creatorId: string) => (await t.pool.query(`select * from container_runs where creator_id = $1 order by created_at`, [creatorId])).rows;

const LIMITS: ContainerLimits = { cpus: 2, memoryMb: 4096, pids: 64, workDiskMb: 64, workFiles: 1000, tmpDiskMb: 64, shmMb: 64, maxSeconds: 600 };

/**
 * A stand-in host. Its container's driver run is where the host acts: with `stop`, the watchdog's note is made (at fault
 * or not) and the run ends with no result, as when Chrome's GPU process is killed; otherwise it sleeps `runMs`.
 */
function standInHost(o: { stop?: 'at-fault' | 'not-at-fault'; runMs?: number; cardPerContainer?: boolean; failStart?: Error; kind?: string } = {}) {
  const h = {
    kind: o.kind ?? 'stand-in', cardPerContainer: o.cardPerContainer ?? false, started: 0, spans: [] as { start: number; end: number }[], destroyed: 0,
    async start(): Promise<JobContainer> {
      if (o.failStart) throw o.failStart;
      h.started += 1;
      const notes: string[] = [];
      let caused = false;
      const hostId = `standin-${randomUUID()}`;
      const c: JobContainer = {
        jobId: 'x', name: 'vf-fixch-standin', workDir: '/app/job', limits: LIMITS, hostId,
        get notes() { return notes; },
        get hostCaused() { return caused; },
        async copyIn() {},
        async run(): Promise<RunResult> {
          const span = { start: Date.now(), end: 0 };
          h.spans.push(span);
          if (o.stop) {
            notes.push(o.stop === 'at-fault' ? 'the graphics card 0\'s free memory fell to 20 MiB; its processes held the most of the card (5000 MiB): its processes on the card were killed (1)' : 'the graphics card 0\'s free memory fell to 20 MiB; the most of the card (4000 MiB) was held by processes that are not this job\'s: its processes on the card were killed (1)');
            caused = o.stop === 'not-at-fault';
          } else await sleep(o.runMs ?? 0);
          span.end = Date.now();
          return { exitCode: 137, stdout: '', stderr: 'Killed', timedOut: false, outputTruncated: false, durationMs: 5 };
        },
        async copyOut() { throw new Error('unused'); },
        async copyOutTo() { throw new Error('unused'); },
        async destroy() { h.destroyed += 1; },
      };
      return c;
    },
  };
  return h as WorkerHost & typeof h;
}

describe('a render the host stopped is charged; the team is told; nothing is given back (DECISIONS-PENDING 72)', () => {
  for (const stop of ['not-at-fault', 'at-fault'] as const) {
    it(`stopped by the watchdog, ${stop === 'at-fault' ? 'for what the film did' : 'for a cause not provable against the film'}: charged, one alert with creator, project, cause and credits, the record says so`, async () => {
      const { creatorId, ws, projectId } = await setup();
      const before = await balance(t.pool, creatorId, { env: ENV });
      const infos: RenderInfo[] = [];
      const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host: standInHost({ stop }), onRendered: (i) => infos.push(i) });
      const r = await tool.render(request(ws, creatorId, projectId));
      expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: BLOCK });
      const msg = (r as { message: string }).message;
      expect(msg).toMatch(/What ran was charged; ViralFarm's team has been told/);
      expect(msg).not.toMatch(/given back|owed back/);
      expect(await balance(t.pool, creatorId, { env: ENV })).toBe(before - BLOCK);
      const e = await entries(creatorId);
      expect(e.map((x) => x.kind)).toEqual(['renderer']);                       // no refund entry, under any key
      expect(infos[0]).toMatchObject({ stoppedByHost: true, atFault: stop === 'at-fault', costMicroCredits: BLOCK, blocks: 1 });
      const a = await alerts(creatorId);
      expect(a).toHaveLength(1);
      expect(a[0].kind).toBe(CONTAINER_ALERTS.render);
      expect(a[0].detail).toMatchObject({ creatorId, projectId, containerId: infos[0].renderId, atFault: stop === 'at-fault', microCredits: BLOCK, credits: 6, providerCostUsdMicros: 3000, blocks: 1 });
      expect(String(a[0].detail.cause)).toMatch(/graphics card 0's free memory fell to 20 MiB/);
      const [run] = await runs(creatorId);
      expect(run).toMatchObject({ kind: 'render', host: 'stand-in', stopped_by_host: true, at_fault: stop === 'at-fault', blocks: 1, charge_key_prefix: `renderer:${infos[0].renderId}:` });
      expect(Number(run.charged_micro_credits)).toBe(BLOCK);
      expect(Number(run.charged_usd_micros)).toBe(3000);
      expect(run.notes).toMatch(/killed/);
    });
  }

  it('a render the host did not stop: its record has an end, no alert is raised', async () => {
    const { creatorId, ws, projectId } = await setup();
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host: standInHost({ runMs: 50 }) });
    const r = await tool.render(request(ws, creatorId, projectId));
    expect(r.costMicroCredits).toBe(BLOCK);
    expect(await alerts(creatorId)).toEqual([]);
    const [run] = await runs(creatorId);
    expect(run).toMatchObject({ ended: 'destroyed', stopped_by_host: false, at_fault: null, blocks: 1 });
    // the record was written before the first block was charged (a crash loses at most its end)
    const [first] = await entries(creatorId);
    expect(new Date(run.created_at).getTime()).toBeLessThanOrEqual(new Date(first.created_at).getTime());
    expect(new Date(run.requested_at).getTime()).toBeLessThanOrEqual(new Date(run.started_at).getTime());
  });

  it('a container that never started costs nothing; the team is told (container_not_started)', async () => {
    const { creatorId, ws, projectId } = await setup();
    const before = await balance(t.pool, creatorId, { env: ENV });
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host: standInHost({ failStart: new Error('[start-failed] the image is not available') }) });
    const r = await tool.render(request(ws, creatorId, projectId));
    expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
    expect(await balance(t.pool, creatorId, { env: ENV })).toBe(before);
    expect(await entries(creatorId)).toEqual([]);
    expect(await runs(creatorId)).toEqual([]);
    const a = await alerts(creatorId);
    expect(a.map((x) => x.kind)).toEqual([CONTAINER_ALERTS.notStarted]);
    expect(a[0].detail).toMatchObject({ projectId, kind: 'render', microCredits: 0 });
    expect(String(a[0].detail.cause)).toMatch(/image is not available/);
  });

  it('a record that cannot be written: the container is stopped before anything is charged (no container runs unrecorded)', async () => {
    const { creatorId, ws, projectId } = await setup();
    const host = standInHost({ runMs: 10 });
    const ledger: ContainerLedger = { opened: async () => { throw new Error('the database refused the record'); }, closed: async () => {}, notStarted: async () => {} };
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, host, ledger });
    const r = await tool.render(request(ws, creatorId, projectId));
    expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
    expect(await entries(creatorId)).toEqual([]);
    expect(host.spans).toEqual([]);
    expect(host.destroyed).toBeGreaterThanOrEqual(1);
  });
});

describe('cards and how many renders at once', () => {
  it('mutant L2: a render on every card (\'*\') waits for another on every card, and for one on card 0', async () => {
    const s = new RenderSlots();
    const a = await s.acquire({ cards: ['*'], max: 10, maxWaitMs: 5000 });
    let got = false;
    const b = s.acquire({ cards: ['*'], max: 10, maxWaitMs: 5000 }).then((r) => { got = true; return r; });
    await sleep(100);
    expect(got).toBe(false);
    a();
    const rb = await b;
    let got0 = false;
    const c = s.acquire({ cards: ['0'], max: 10, maxWaitMs: 5000 }).then((r) => { got0 = true; return r; });
    await sleep(100);
    expect(got0).toBe(false);
    rb();
    (await c)();
  });

  it('RENDER_GPU_DEVICES=all on a machine with two cards: refused before anything starts or is charged (B2 fault 1)', async () => {
    const { creatorId, ws, projectId } = await setup();
    const bin = tmp('vf-fixch-smi-');
    fs.writeFileSync(path.join(bin, 'nvidia-smi'), '#!/bin/sh\ncase "$*" in *memory.free*) printf "5000\\n5000\\n"; exit 0 ;; esac\nexit 1\n', { mode: 0o755 });
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    try {
      const host = standInHost({ runMs: 10 });
      const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:no-such-gpu-image', RENDER_GPU_DEVICES: 'all' }, host });
      const r = await tool.render(request(ws, creatorId, projectId));
      expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
      expect((r as { message: string }).message).toMatch(/RENDER_GPU_DEVICES=all on a machine with 2 graphics cards/);
      expect(host.started).toBe(0);
      expect(await entries(creatorId)).toEqual([]);
    } finally { process.env.PATH = was; }
  });

  it('a host that gives each container its own card (Modal): two renders run at once under RENDER_MAX_CONCURRENT=2, the third waits; with a shared card, one at a time', async () => {
    const lockDir = tmp('vf-fixch-cardlocks-');
    const run3 = async (cardPerContainer: boolean) => {
      const { creatorId, ws, projectId } = await setup();
      const host = standInHost({ runMs: 700, cardPerContainer });
      const env = { ...ENV, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:no-such-gpu-image', RENDER_GPU_DEVICES: '0', RENDER_MAX_CONCURRENT: '2', RENDER_SLOTS: 'process', RENDER_CARD_LOCK_DIR: lockDir };
      const tool = new RenderTool({ db: t.pool, env, host });
      await Promise.all([0, 1, 2].map(() => tool.render(request(ws, creatorId, projectId))));
      const s = host.spans.sort((x, y) => x.start - y.start);
      const overlap = (x: { start: number; end: number }, y: { start: number; end: number }) => x.start < y.end && y.start < x.end;
      return { s, at01: overlap(s[0], s[1]), at12: overlap(s[1], s[2]) && overlap(s[0], s[2]) };
    };
    const own = await run3(true);
    expect(own.s).toHaveLength(3);
    expect(own.at01).toBe(true);           // two at once
    expect(own.at12).toBe(false);          // never three
    const shared = await run3(false);
    expect(shared.s).toHaveLength(3);
    expect(shared.at01).toBe(false);       // one card, one render
  }, 30_000);
});

describe('RENDER_MAX_CONCURRENT shared through Postgres (REQ-TECH-89)', () => {
  const opts = { leaseSeconds: 5, pollMs: 50 };
  const held = async () => Number((await t.pool.query(`select count(*)::int as n from render_slot_claims where granted_at is not null`)).rows[0].n);
  const rows = async () => Number((await t.pool.query(`select count(*)::int as n from render_slot_claims`)).rows[0].n);

  it('two processes, a limit of 1: the second waits until the first gives its slot back; three waiters are served in the order they asked', async () => {
    const p1 = new SharedRenderSlots(t.pool, { ...opts, pool: 'order', holder: 'process-1' });
    const p2 = new SharedRenderSlots(t.pool, { ...opts, pool: 'order', holder: 'process-2' });
    const a = await p1.acquire({ max: 1, maxWaitMs: 5000 });
    const order: string[] = [];
    const w = (s: SharedRenderSlots, n: string) => s.acquire({ max: 1, maxWaitMs: 10_000 }).then(async (rel) => { order.push(n); await sleep(100); await rel(); });
    const x = w(p2, 'x'); await sleep(60);
    const y = w(p1, 'y'); await sleep(60);
    const z = w(p2, 'z');
    await sleep(300);
    expect(order).toEqual([]);
    expect(await p1.held()).toBe(1);
    await a();
    await Promise.all([x, y, z]);
    expect(order).toEqual(['x', 'y', 'z']);
    expect(await rows()).toBe(0);
  }, 30_000);

  it('a crashed holder (it stopped renewing) gives its slot back within its lease', async () => {
    // a holder that died: its row stays, granted, with a lease that is about to run out
    await t.pool.query(`insert into render_slot_claims (pool, ticket, holder, granted_at, expires_at) values ('crash', $1, 'dead.1.1', now(), now() + interval '1 second')`, [randomUUID()]);
    const s = new SharedRenderSlots(t.pool, { ...opts, pool: 'crash' });
    const t0 = Date.now();
    const rel = await s.acquire({ max: 1, maxWaitMs: 10_000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(Date.now() - t0).toBeLessThan(5000);
    await rel();
  }, 30_000);

  it('a waiter leaves cleanly when its turn stops, when its time runs out, and when its creator cannot pay a block; the line goes on', async () => {
    const s = new SharedRenderSlots(t.pool, { ...opts, pool: 'leave' });
    const a = await s.acquire({ max: 1, maxWaitMs: 5000 });
    const ac = new AbortController();
    const stopped = s.acquire({ max: 1, maxWaitMs: 10_000, signal: ac.signal });
    const poor = s.acquire({ max: 1, maxWaitMs: 10_000, stillWanted: async () => 'the balance no longer covers a block' });
    const timed = s.acquire({ max: 1, maxWaitMs: 300 });
    let nextGot = false;
    const next = s.acquire({ max: 1, maxWaitMs: 10_000 }).then((r) => { nextGot = true; return r; });
    ac.abort();
    await expect(stopped).rejects.toMatchObject({ reason: 'aborted' });
    await expect(poor).rejects.toMatchObject({ reason: 'credits' });
    await expect(timed).rejects.toMatchObject({ reason: 'timeout' });
    expect(nextGot).toBe(false);
    expect(Number((await t.pool.query(`select count(*)::int as n from render_slot_claims where pool = 'leave'`)).rows[0].n)).toBe(2);   // a and next
    await a();
    await (await next)();
    expect(Number((await t.pool.query(`select count(*)::int as n from render_slot_claims where pool = 'leave'`)).rows[0].n)).toBe(0);
    expect(await held()).toBe(0);
  }, 30_000);

  it('through the render tool: one render runs at a time across two tools; a creator who runs out of credits while waiting leaves the line, nothing charged', async () => {
    const env = { ...ENV, RENDER_MODE: 'sandbox', RENDER_MAX_CONCURRENT: '1', RENDER_SLOT_LEASE_SECONDS: '5', RENDER_SLOT_POLL_MS: '50' };
    const rich = await setup();
    const poor = await setup(7);                                 // one block (6 credits) and a little
    const host = standInHost({ runMs: 1500 });
    const t1 = new RenderTool({ db: t.pool, env, host }), t2 = new RenderTool({ db: t.pool, env, host });
    const first = t1.render(request(rich.ws, rich.creatorId, rich.projectId));
    await sleep(300);
    const second = t2.render(request(poor.ws, poor.creatorId, poor.projectId));
    await sleep(300);
    // the poor creator's credits are spent elsewhere while it waits (a 2-credit voice charge, say)
    await t.pool.query(`insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
      values ($1, $2, 'voice', -2000000, 1000, 500, 1000, $3)`, [poor.creatorId, poor.projectId, `spend-${randomUUID()}`]);
    const r2 = await second;
    expect(r2).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: 0 });
    expect((r2 as { message: string }).message).toMatch(/left the line/);
    expect(await entries(poor.creatorId)).toEqual([]);
    const r1 = await first;
    expect(r1.costMicroCredits).toBe(BLOCK);
    expect(host.spans).toHaveLength(1);
    expect(await rows()).toBe(0);
  }, 30_000);
});

describe('the production command factory (mutant K2) and the command container\'s record and alerts', () => {
  const CMD_ENV = { ...CREDITS_ENV, AGENT_COMMANDS: '1', COMMAND_IMAGE: 'fake', COMMAND_TIMEOUT_SECONDS: '30', COMMAND_MAX_OUTPUT_BYTES: '1000', COMMAND_CONTAINER_IDLE_SECONDS: '60', COMMAND_BLOCK_SECONDS: '1', COMMAND_USD_MICROS_PER_SECOND: '1000' };
  // a block: $0.001 = 2 credits
  const turn = (creatorId: string, projectId: string, ac: AbortController) => {
    const root = tmp('vf-fixch-cmd-');
    const ws = path.join(root, 'ws'); fs.mkdirSync(path.join(ws, 'film'), { recursive: true }); fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'x');
    fs.mkdirSync(path.join(root, 'scratch'));
    return { projectId, creatorId, turnId: randomUUID(), workspaceDir: ws, scratchDir: path.join(root, 'scratch'), signal: ac.signal, record: async () => {} };
  };

  it('K2: a block whose charge waits on a lock and which the balance cannot pay ends `credits` within the grace, as the factory wires the balance check', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 3_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });   // one block and a half
    const host = new FolderHost();
    let lock: pg.PoolClient | null = null;
    host.commands.set('long', async () => {
      // block 1 is paid; now a lock is held on the creator's balance row, so block 2's charge waits
      lock = await t.pool.connect();
      await lock.query('begin');
      await lock.query('select 1 from credit_accounts where creator_id = $1 for update', [creatorId]);
      await sleep(20_000);
      return { stdout: 'done' };
    });
    const ac = new AbortController();
    const session = commandSessions({ db: t.pool, env: CMD_ENV, host, namePrefix: 'vf-fixch-' })(turn(creatorId, randomUUID(), ac));
    try {
      const t0 = Date.now();
      const r = await session.run({ command: 'long', signal: ac.signal });
      expect(r.ended).toBe('credits');                           // without the balance check: `error`, "not confirmed in time"
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      if (lock) { await (lock as pg.PoolClient).query('rollback'); (lock as pg.PoolClient).release(); }
      await session.close('end');
    }
  }, 30_000);

  it('a command container the host stopped: charged, its record says so, one alert command_container_stopped_by_host; one that never started: nothing charged, container_not_started', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 100_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const projectId = randomUUID();
    const host = new FolderHost();
    host.commands.set('preempted', async (_dir, c) => {
      // as Modal ending a Sandbox under a command: the host's note, then the container is gone
      Object.assign(c, { notes: ['Modal ended the Sandbox sb-x on its own (TERMINATION_REASON_PREEMPTED), a cause not provable against the job'], hostCaused: true });
      await c.destroy();
      return {};
    });
    const ac = new AbortController();
    const session = commandSessions({ db: t.pool, env: CMD_ENV, host, namePrefix: 'vf-fixch-' })(turn(creatorId, projectId, ac));
    const r = await session.run({ command: 'preempted', signal: ac.signal });
    expect(r.ended).toBe('error');
    await session.close('end');
    const a = await alerts(creatorId);
    expect(a.map((x) => x.kind)).toEqual([CONTAINER_ALERTS.command]);
    expect(a[0].detail).toMatchObject({ creatorId, projectId, atFault: false, microCredits: 2_000_000, credits: 2, blocks: 1 });
    expect(String(a[0].detail.cause)).toMatch(/PREEMPTED/);
    const [run] = await runs(creatorId);
    expect(run).toMatchObject({ kind: 'command', host: 'fake-folder', stopped_by_host: true, at_fault: false, blocks: 1 });
    expect(Number(run.charged_micro_credits)).toBe(2_000_000);
    expect((await t.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'refund'`, [creatorId])).rows[0].n).toBe(0);

    const failing = new FolderHost();
    failing.failStart = new Error('[start-failed] no such image');
    const s2 = commandSessions({ db: t.pool, env: CMD_ENV, host: failing, namePrefix: 'vf-fixch-' })(turn(creatorId, projectId, new AbortController()));
    const r2 = await s2.run({ command: 'anything', signal: new AbortController().signal });
    expect(r2).toMatchObject({ ended: 'error', costMicroCredits: 0 });
    await s2.close('end');
    const a2 = await alerts(creatorId);
    expect(a2.map((x) => x.kind)).toEqual([CONTAINER_ALERTS.command, CONTAINER_ALERTS.notStarted]);
    expect(a2[1].detail).toMatchObject({ kind: 'command', microCredits: 0 });
  }, 30_000);
});

describe('a slow render charge across a stop does not need the stand-in host', () => {
  it('the startProcess seam still renders without a host or a record (local tests)', async () => {
    const { creatorId, ws, projectId } = await setup();
    const proc = (_job: RenderJob) => ({ done: sleep(20).then((): Rendered => ({ driver: { ok: false, code: 'test', message: 'a stand-in render' } as never, file: null, sha256: null, probe: null, unsandboxed: false })), stop: async () => {} });
    const tool = new RenderTool({ db: t.pool, env: { ...ENV, RENDER_MODE: 'sandbox' }, startProcess: proc });
    const r = await tool.render(request(ws, creatorId, projectId));
    expect(r.costMicroCredits).toBe(BLOCK);
    expect(await runs(creatorId)).toEqual([]);
  });
});

void SlotWaitError;
