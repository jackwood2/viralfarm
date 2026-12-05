// REQ-TECH-80: "Everything the machine provider bills for a creator's work is charged to that creator. A container is
// charged for its whole life, from start to destruction, not only for the seconds of the render or command inside it
// ... The cost the provider reports for each container can be set beside what was charged for it (REQ-TECH-78)."
// RTM: "a container that took time to start and to copy files is charged for its whole life; the amount charged for a
// container matches the provider's reported cost for it within the tolerance".
//
// On lib/host's Modal host with the offline stand-in of Modal's API (tests/helpers/modal-standin.ts), through lib/render
// (a render container with a card) and lib/commands (a command container without one), on local Postgres:
//   - the Sandbox takes 1.5 s to be made ready (its set-up) and 0.8 s per copy of files in: time Modal bills;
//   - the price of a second is what the container asks for at the rates set (TEST VALUES below, not Modal's), the
//     Sandbox multiplier applied to a container without a card;
//   - the provider's report is a stand-in written here, independently of lib/host's arithmetic: Modal bills a Sandbox
//     from its creation to its end at its request (docs/evidence/provider-costs.md section 3.1), so its cost is that life
//     times the price, in floating point;
//   - THE TOLERANCE: what was charged is never less than the provider's cost, and exceeds it by less than one block's
//     price plus one micro-dollar of rounding: REQ-PROD-61 charges whole blocks before they begin and does not return the
//     unused part of the last one; our clock also starts when creation is ASKED and stops when the end is SEEN, so it
//     spans a little more than the provider's.
// What is NOT charged (measured or counted elsewhere, the owner's open decision): network egress (the containers have
// no network), stored files and data sent (counted in project_files and project_media_links, lib/projects).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { RenderTool, readRenderConfig, type RenderInfo } from '../lib/render';
import { commandSessions, readCommandConfig } from '../lib/commands';
import { ModalHost, packTar, unpackTarStrict } from '../lib/host';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { ModalStandIn, type FakeSandbox } from './helpers/modal-standin';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); roots.push(d); return d; };

let t: LedgerTestDb;
beforeAll(async () => { t = await createLedgerTestDb('reqtech80'); });
afterAll(async () => { await t?.drop(); for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** TEST VALUES, deliberately not Modal's. */
const RATE = { cpu: 0.00001, mem: 0.000002, t4: 0.0001, mult: 3 };
const MODAL_RATES = { MODAL_CPU_USD_PER_CORE_SECOND: '0.00001', MODAL_MEMORY_USD_PER_GIB_SECOND: '0.000002', MODAL_GPU_USD_PER_SECOND: 'T4:0.0001', MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: '3' };
const BASE = {
  ...CREDITS_ENV, ...MODAL_RATES, JOB_HOST: 'modal', MODAL_IMAGE_ID: 'im-StandInCpu0000000000', MODAL_GPU_IMAGE_ID: 'im-StandInGpu0000000000', MODAL_LEASE_SECONDS: '60',
  JOB_RENDER_CPUS: '2', JOB_RENDER_MEMORY_MB: '4096', JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '2048',
};
/** The provider's report, a stand-in: the Sandbox's life (creation to end) times its price, in USD. */
function providerCostUsd(sb: FakeSandbox): number {
  const life = ((sb.endedAt ?? Date.now()) - sb.createdAt) / 1000;
  const cpuMem = sb.spec.cpu * RATE.cpu + (sb.spec.memoryMiB / 1024) * RATE.mem;
  return life * (sb.spec.gpu ? cpuMem + RATE.t4 : cpuMem * RATE.mult);
}

/** The stand-in Modal, with a set-up that takes 1.5 s and copies in that take 0.8 s (billed time around the work). */
function slowModal(work: Record<string, number>) {
  const api = new ModalStandIn();
  api.handlers.set('sh', async (p) => {
    const script = p.cmd[2] ?? '';
    if (/^install -d /.test(script)) { await sleep(1500); p.exit(0); return; }               // the Sandbox's set-up
    if (/kill -9 -1/.test(script)) { p.exit(0); return; }
    p.out('\0'); p.exit(0);
  });
  api.handlers.set('tar', async (p, sb) => {
    if (p.cmd.includes('-x')) { await sleep(800); for (const [n, b] of unpackTarStrict(p.stdin)) sb.files.set(n, b); p.exit(0); return; }
    p.out(packTar(sb.files)); p.exit(0);
  });
  for (const [cmd, ms] of Object.entries(work)) api.handlers.set(cmd, async (p) => { await sleep(ms); p.exit(cmd === 'node' ? 1 : 0); });
  return api;
}

async function creator() {
  const { creatorId } = await newCreator(t.pool);
  await purchaseCredits(t.pool, { creatorId, microCredits: 1000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
  return creatorId;
}
const runOf = async (id: string) => (await t.pool.query(`select * from container_runs where id = $1`, [id])).rows[0];
const chargedFor = async (prefix: string) => (await t.pool.query(`select coalesce(sum(provider_cost_usd_micros), 0)::bigint as usd, coalesce(sum(-micro_credits), 0)::bigint as mc, count(*)::int as n from credit_entries where idempotency_key like $1 || '%'`, [prefix])).rows[0];

describe('REQ-TECH-80: a container is charged for its whole life, and what was charged sits beside the provider\'s cost', () => {
  it('the price of a block on Modal is what the container asks for at the rates set; the flat placeholder is not needed there, and a missing rate is named', () => {
    const env = { ...BASE, RENDER_BLOCK_SECONDS: '1', LOOK_MAX_FRAMES: '3', RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:gpu-test' };
    const cfg = readRenderConfig(env);
    // 2 cores x 10 + 4 GiB x 2 + 100 (the T4) = 128 micro-dollars a second (a card: list CPU and memory)
    expect(cfg).toMatchObject({ usdMicrosPerSecond: null, blockUsdMicros: 128, price: { kind: 'modal', usdPicosPerSecond: 128_000_000n, gpu: 'T4' } });
    // 1 core x 10 + 2 GiB x 2 = 14, x 3 (no card) = 42
    const c = readCommandConfig({ ...BASE, COMMAND_BLOCK_SECONDS: '10', COMMAND_TIMEOUT_SECONDS: '5', COMMAND_MAX_OUTPUT_BYTES: '1000', COMMAND_CONTAINER_IDLE_SECONDS: '5' });
    expect(c).toMatchObject({ usdMicrosPerSecond: null, blockUsdMicros: 420, usdPicosPerSecond: 42_000_000n });
    expect(() => readRenderConfig({ ...env, MODAL_GPU_USD_PER_SECOND: undefined })).toThrow(/MODAL_GPU_USD_PER_SECOND is not set/);
    // on Docker the placeholder is still required
    expect(() => readRenderConfig({ ...env, JOB_HOST: undefined })).toThrow(/RENDER_USD_MICROS_PER_SECOND is not set/);
  });

  it('a render: the set-up, the copy of files and the destruction are charged, not only the render; charged within one block of the provider\'s cost, never under it', async () => {
    const api = slowModal({ node: 500 });
    const creatorId = await creator();
    const ws = tmp('vf-req80-ws-');
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify([{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }]));
    const env = { ...BASE, RENDER_BLOCK_SECONDS: '1', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:gpu-test' };
    const host = new ModalHost({ api, env });
    const infos: RenderInfo[] = [];
    const tool = new RenderTool({ db: t.pool, env, host, onRendered: (i) => infos.push(i) });
    const projectId = randomUUID();
    const r = await tool.render({ kind: 'draft', projectId, creatorId, turnId: 'turn-80', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: [{ shot: 'a', word: 0 }, { shot: 'b', word: 1 }], signal: new AbortController().signal });
    expect(r.ok).toBe(false);                                 // the stand-in draws nothing; what it ran is what counts here
    const info = infos[0];
    const sb = api.sandboxes.find((s) => s.id === info.hostId)!;
    expect(sb.running).toBe(false);
    const life = (sb.endedAt! - sb.createdAt) / 1000;
    expect(life).toBeGreaterThan(2.7);                        // set-up 1.5 + copy 0.8 + the run 0.5 (timers may fire a little early)
    const run = await runOf(info.renderId);
    expect(run).toMatchObject({ kind: 'render', host: 'modal', host_id: sb.id, gpu: 'T4', memory_mib: 4096, block_seconds: 1, stopped_by_host: false });
    expect(Number(run.cpus)).toBe(2);
    expect(Number(run.usd_picos_per_second)).toBe(128_000_000);
    expect(Number(run.block_usd_micros)).toBe(128);
    // whole life: the record spans the provider's life, and the blocks cover it
    expect(new Date(run.requested_at).getTime()).toBeLessThanOrEqual(sb.createdAt);
    expect(new Date(run.ended_at).getTime()).toBeGreaterThanOrEqual(sb.endedAt!);
    expect(run.blocks).toBeGreaterThanOrEqual(Math.ceil(life));
    const charged = await chargedFor(run.charge_key_prefix);
    expect(Number(charged.usd)).toBe(Number(run.charged_usd_micros));
    expect(Number(charged.mc)).toBe(Number(run.charged_micro_credits));
    expect(charged.n).toBe(run.blocks);
    // beside the provider's figure, within the tolerance
    const provider = providerCostUsd(sb) * 1e6;
    console.log(`[REQ-TECH-80] render: Sandbox life ${life.toFixed(3)} s; provider (stand-in) ${provider.toFixed(1)} micro-USD; charged ${charged.usd} micro-USD in ${run.blocks} blocks of ${run.block_usd_micros}`);
    expect(Number(charged.usd)).toBeGreaterThanOrEqual(Math.floor(provider));
    expect(Number(charged.usd) - provider).toBeLessThan(Number(run.block_usd_micros) + 1);
  }, 60_000);

  it('a command container: started, copied into, three commands and kept between them, destroyed: its whole life charged, within one block of the provider\'s cost', async () => {
    const api = slowModal({ bash: 300 });
    const creatorId = await creator();
    const root = tmp('vf-req80-cmd-');
    const ws = path.join(root, 'ws'); fs.mkdirSync(path.join(ws, 'voice'), { recursive: true }); fs.writeFileSync(path.join(ws, 'voice', 'a.wav'), Buffer.from('RIFF'));
    fs.mkdirSync(path.join(root, 'scratch'));
    const env = { ...BASE, AGENT_COMMANDS: '1', COMMAND_IMAGE: 'viralfarm-worker:test', COMMAND_TIMEOUT_SECONDS: '30', COMMAND_MAX_OUTPUT_BYTES: '1000', COMMAND_CONTAINER_IDLE_SECONDS: '60', COMMAND_BLOCK_SECONDS: '1' };
    const host = new ModalHost({ api, env });
    const ac = new AbortController();
    const projectId = randomUUID();
    const session = commandSessions({ db: t.pool, env, host, namePrefix: 'vf-req80-' })({ projectId, creatorId, turnId: 'turn-80', workspaceDir: ws, scratchDir: path.join(root, 'scratch'), signal: ac.signal, record: async () => {} });
    for (let i = 0; i < 3; i++) { const r = await session.run({ command: `echo ${i}`, signal: ac.signal }); expect(r.ended).toBe('exit'); await sleep(200); }
    await session.close('end');
    const runs = (await t.pool.query(`select * from container_runs where creator_id = $1`, [creatorId])).rows;
    expect(runs).toHaveLength(1);
    const run = runs[0];
    const sb = api.sandboxes.find((s) => s.id === run.host_id)!;
    const life = (sb.endedAt! - sb.createdAt) / 1000;
    expect(run).toMatchObject({ kind: 'command', host: 'modal', gpu: null, memory_mib: 2048, block_seconds: 1 });
    expect(Number(run.usd_picos_per_second)).toBe(42_000_000);
    expect(new Date(run.requested_at).getTime()).toBeLessThanOrEqual(sb.createdAt);
    expect(new Date(run.ended_at).getTime()).toBeGreaterThanOrEqual(sb.endedAt!);
    const charged = await chargedFor(run.charge_key_prefix);
    const provider = providerCostUsd(sb) * 1e6;
    console.log(`[REQ-TECH-80] command: Sandbox life ${life.toFixed(3)} s; provider (stand-in) ${provider.toFixed(1)} micro-USD; charged ${charged.usd} micro-USD in ${run.blocks} blocks of ${run.block_usd_micros}`);
    expect(Number(charged.usd)).toBe(Number(run.charged_usd_micros));
    expect(Number(charged.usd)).toBeGreaterThanOrEqual(Math.floor(provider));
    expect(Number(charged.usd) - provider).toBeLessThan(Number(run.block_usd_micros) + 1);
  }, 60_000);

  it('a crash loses at most the end: the row and the charges exist from the first block; the end is written once and never changed', async () => {
    const creatorId = await creator();
    const id = randomUUID();
    await t.pool.query(`insert into container_runs (id, creator_id, project_id, kind, host, host_id, charge_key_prefix, requested_at, started_at, cpus, memory_mib, lifetime_seconds, block_seconds, block_usd_micros)
      values ($1, $2, $3, 'render', 'modal', 'sb-x', $4, now(), now(), 2, 4096, 600, 1, 128)`, [id, creatorId, randomUUID(), `renderer:${id}:`]);
    const end = `update container_runs set ended_at = now(), ended = 'destroyed', stopped_by_host = false, blocks = 1, charged_micro_credits = 1, charged_usd_micros = 1 where id = $1`;
    await t.pool.query(end, [id]);
    await expect(t.pool.query(end, [id])).rejects.toThrow(/written once/);
    await expect(t.pool.query(`update container_runs set host_id = 'sb-y' where id = $1`, [id])).rejects.toThrow(/written once/);
    await expect(t.pool.query(`delete from container_runs where id = $1`, [id])).rejects.toThrow(/refused/);
    // a half-written end is refused by the table itself
    const id2 = randomUUID();
    await t.pool.query(`insert into container_runs (id, creator_id, project_id, kind, host, host_id, charge_key_prefix, requested_at, started_at, cpus, memory_mib, lifetime_seconds, block_seconds, block_usd_micros)
      values ($1, $2, $3, 'command', 'modal', 'sb-z', $4, now(), now(), 1, 2048, 600, 1, 42)`, [id2, creatorId, randomUUID(), `command:${id2}:`]);
    await expect(t.pool.query(`update container_runs set ended_at = now() where id = $1`, [id2])).rejects.toThrow(/container_runs_end_whole/);
  });

  it('team-only: the API\'s creator roles can neither read nor write a record', async () => {
    const c = await t.pool.connect();
    try {
      for (const role of ['anon', 'authenticated']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await expect(c.query('select * from container_runs limit 1')).rejects.toThrow(/permission denied/);
        await c.query('rollback');
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await expect(c.query(`select * from render_slot_claims limit 1`)).rejects.toThrow(/permission denied/);
        await c.query('rollback');
      }
      await c.query('begin');
      await c.query('set local role service_role');
      await c.query('select count(*) from container_runs');
      await c.query(`select * from render_slots_private.take('svc', gen_random_uuid(), 'h', 1, 5, null, null, false)`);
      await c.query('rollback');
    } finally { c.release(); }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Live, on Modal (costs money): JOB_HOST_TESTS=modal MODAL_LIVE_RENDER=1, run through tools/modal-probe/with-modal-env.sh
// with MODAL_IMAGE_ID and MODAL_GPU_IMAGE_ID. Two drafts of the 7-second sample at once, each in its own T4 Sandbox,
// through lib/render with JOB_HOST=modal and RENDER_MAX_CONCURRENT=2 counted in Postgres (REQ-TECH-89, item 3 of the
// fix round: a host with a card per container runs them at once); each container's record set beside Modal's own
// figure for its Sandbox (SandboxGetStats). The rates here are the live run's configuration: Modal's published rates
// read on 2026-12-05 (docs/evidence/provider-costs.md section 3.1), so the two can be compared; each can be overridden
// from the environment. The records are written to tmp/fix-render-charging/records.json for tools/modal/costs.mjs.
// ---------------------------------------------------------------------------------------------------------------------
const liveSkip = process.env.JOB_HOST_TESTS !== 'modal' || process.env.MODAL_LIVE_RENDER !== '1' ? 'set JOB_HOST_TESTS=modal and MODAL_LIVE_RENDER=1 (it costs money)'
  : !process.env.MODAL_TOKEN_ID || !process.env.MODAL_GPU_IMAGE_ID ? 'Modal\'s token or MODAL_GPU_IMAGE_ID is not in the environment' : null;

/**
 * Modal's own figure for a Sandbox, once it has stopped changing: Modal's billing data arrives late (measured: a
 * 13 s command Sandbox read 2 s worth right after its end, its whole life four minutes later). Read every 30 s until two
 * reads agree, at most `maxMs`.
 */
async function settledStats(api: { fromId(id: string): Promise<{ stats?(): Promise<{ cost: string | null; costByResource: Record<string, string> } | null> }> }, id: string, maxMs = 420_000) {
  const t0 = Date.now();
  let last: { cost: string | null; costByResource: Record<string, string> } | null = null;
  for (;;) {
    const now = (await (await api.fromId(id)).stats?.()) ?? null;
    if (now?.cost && last?.cost === now.cost) return now;
    last = now;
    if (Date.now() - t0 > maxMs) return now;
    await sleep(30_000);
  }
}

describe.skipIf(!!liveSkip)('REQ-TECH-80 live: two renders at once on Modal, our record beside Modal\'s cost', () => {
  it('two drafts at once in two T4 Sandboxes; each record beside Modal\'s figure for its Sandbox', async () => {
    const { SAMPLE_BEATS, SAMPLE_FILM, sampleWords, toneWav } = await import('./helpers/render-fixtures');
    const creatorId = await creator();
    const ws = [0, 1].map(() => {
      const d = tmp('vf-req80-live-');
      fs.mkdirSync(path.join(d, 'film')); fs.mkdirSync(path.join(d, 'voice'));
      fs.copyFileSync(SAMPLE_FILM, path.join(d, 'film', 'film.js'));
      fs.writeFileSync(path.join(d, 'voice', 'narration.wav'), toneWav(6.6));
      fs.writeFileSync(path.join(d, 'voice', 'narration.words.json'), JSON.stringify(sampleWords()));
      return d;
    });
    const live = (k: string, v: string) => process.env[k] || v;
    const env = {
      ...process.env, ...CREDITS_ENV, JOB_HOST: 'modal', RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:gpu-test',
      MODAL_CPU_USD_PER_CORE_SECOND: live('MODAL_CPU_USD_PER_CORE_SECOND', '0.0000131'), MODAL_MEMORY_USD_PER_GIB_SECOND: live('MODAL_MEMORY_USD_PER_GIB_SECOND', '0.00000222'),
      MODAL_GPU_USD_PER_SECOND: live('MODAL_GPU_USD_PER_SECOND', 'T4:0.000150'), MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: live('MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER', '3'),
      RENDER_BLOCK_SECONDS: '30', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', RENDER_MAX_CONCURRENT: '2', RENDER_SLOT_POLL_MS: '500',
      JOB_CONTAINER_PREFIX: 'vf-fixch-live-', JOB_RENDER_CPUS: '8', JOB_RENDER_MEMORY_MB: '16384', JOB_RENDER_PIDS: '4096', RENDER_CONCURRENCY: '4', JOB_RENDER_MAX_SECONDS: '600',
    };
    const host = new ModalHost({ env });
    const infos: RenderInfo[] = [];
    try {
      const tool = new RenderTool({ db: t.pool, env, host, onRendered: (i) => infos.push(i) });
      const projectId = randomUUID();
      const t0 = Date.now();
      const rs = await Promise.all(ws.map((w) => tool.render({ kind: 'draft', projectId, creatorId, turnId: 'turn-live', workspaceDir: w, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: SAMPLE_BEATS, signal: new AbortController().signal })));
      console.log(`[REQ-TECH-80 live] two drafts in ${Date.now() - t0} ms: ${JSON.stringify(rs.map((r, i) => ({ ok: r.ok, cost: r.costMicroCredits, blocks: infos[i]?.blocks, runningMs: Math.round(infos[i]?.runningMs ?? 0), waitedMs: infos[i]?.waitedMs, hostId: infos[i]?.hostId, renderer: infos[i]?.renderer, message: r.ok ? undefined : (r as { message?: string }).message?.slice(0, 400) })))}`);
      for (const r of rs) expect(r.ok, JSON.stringify(r).slice(0, 800)).toBe(true);
    } finally { await host.close(); }
    const runs = (await t.pool.query(`select * from container_runs where creator_id = $1 order by started_at`, [creatorId])).rows;
    expect(runs).toHaveLength(2);
    // at once: each started before the other ended
    expect(Date.parse(runs[1].started_at)).toBeLessThan(Date.parse(runs[0].ended_at));
    const out = path.join(__dirname, '..', 'tmp', 'fix-render-charging');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'records.json'), JSON.stringify(runs, null, 1));
    const reader = new ModalHost({ env: process.env });
    const api = await reader.api();
    try {
      for (const run of runs) {
        const stats = await settledStats(api, run.host_id);
        const ours = Number(run.charged_usd_micros) / 1e6, theirs = stats?.cost ? Number(stats.cost) : null;
        const life = (Date.parse(run.ended_at) - Date.parse(run.requested_at)) / 1000;
        console.log(`[REQ-TECH-80 live] ${run.host_id}: life ${life.toFixed(1)} s (requested to ended), ${run.blocks} blocks of $${Number(run.block_usd_micros) / 1e6}: ours $${ours.toFixed(6)}; Modal $${theirs ?? '(not yet)'}; ours - Modal ${theirs === null ? '?' : (ours - theirs).toFixed(6)}`);
        if (theirs !== null) {
          expect(ours).toBeGreaterThanOrEqual(theirs * 0.97);
          expect(ours - theirs).toBeLessThan(Number(run.block_usd_micros) / 1e6 + theirs * 0.05);
        }
      }
    } finally { await reader.close(); }
  }, 1_800_000);

  it('a command container (no card: the Sandbox multiplier) through lib/commands; its record beside Modal\'s figure', async () => {
    const creatorId = await creator();
    const root = tmp('vf-req80-live-cmd-');
    const ws = path.join(root, 'ws'); fs.mkdirSync(path.join(ws, 'voice'), { recursive: true }); fs.writeFileSync(path.join(ws, 'voice', 'a.txt'), 'hello');
    fs.mkdirSync(path.join(root, 'scratch'));
    const live = (k: string, v: string) => process.env[k] || v;
    const env = {
      ...process.env, ...CREDITS_ENV, JOB_HOST: 'modal', AGENT_COMMANDS: '1', COMMAND_IMAGE: 'viralfarm-worker:test', COMMAND_TIMEOUT_SECONDS: '60', COMMAND_MAX_OUTPUT_BYTES: '4096',
      COMMAND_CONTAINER_IDLE_SECONDS: '120', COMMAND_BLOCK_SECONDS: '10', JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '2048', JOB_COMMAND_MAX_SECONDS: '300',
      MODAL_CPU_USD_PER_CORE_SECOND: live('MODAL_CPU_USD_PER_CORE_SECOND', '0.0000131'), MODAL_MEMORY_USD_PER_GIB_SECOND: live('MODAL_MEMORY_USD_PER_GIB_SECOND', '0.00000222'),
      MODAL_GPU_USD_PER_SECOND: live('MODAL_GPU_USD_PER_SECOND', 'T4:0.000150'), MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: live('MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER', '3'),
    };
    const host = new ModalHost({ env });
    const ac = new AbortController();
    const session = commandSessions({ db: t.pool, env, host, namePrefix: 'vf-fixch-live-' })({ projectId: randomUUID(), creatorId, turnId: 'turn-live', workspaceDir: ws, scratchDir: path.join(root, 'scratch'), signal: ac.signal, record: async () => {} });
    try {
      for (const command of ['cat voice/a.txt', 'ls -la voice', 'sleep 5; echo done']) {
        const r = await session.run({ command, signal: ac.signal });
        expect(r.ended, r.stderr).toBe('exit');
      }
    } finally { await session.close('end'); await host.close(); }
    const [run] = (await t.pool.query(`select * from container_runs where creator_id = $1`, [creatorId])).rows;
    expect(run).toMatchObject({ kind: 'command', host: 'modal', gpu: null });
    fs.writeFileSync(path.join(__dirname, '..', 'tmp', 'fix-render-charging', 'records-command.json'), JSON.stringify([run], null, 1));
    const reader = new ModalHost({ env: process.env });
    const api = await reader.api();
    try {
      const stats = await settledStats(api, run.host_id);
      const ours = Number(run.charged_usd_micros) / 1e6, theirs = stats?.cost ? Number(stats.cost) : null;
      const life = (Date.parse(run.ended_at) - Date.parse(run.requested_at)) / 1000;
      console.log(`[REQ-TECH-80 live] command ${run.host_id}: life ${life.toFixed(1)} s, ${run.blocks} blocks of $${Number(run.block_usd_micros) / 1e6}: ours $${ours.toFixed(6)}; Modal $${theirs ?? '(not yet)'} ${JSON.stringify(stats?.costByResource ?? {})}; ours - Modal ${theirs === null ? '?' : (ours - theirs).toFixed(6)}`);
      if (theirs !== null) {
        expect(ours).toBeGreaterThanOrEqual(theirs * 0.97);
        expect(ours - theirs).toBeLessThan(Number(run.block_usd_micros) / 1e6 + theirs * 0.05);
      }
    } finally { await reader.close(); }
  }, 900_000);
});
