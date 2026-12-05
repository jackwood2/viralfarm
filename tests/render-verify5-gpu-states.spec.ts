// Verifier pass over RENDER_MODE=sandbox-gpu (docs/verification/sandbox-gpu-2026-12-04.md): machine states that must
// fail cleanly, and what each costs the customer, through lib/render's RenderTool on the local Postgres.
//
// lib/render charges block 1 BEFORE the container starts (lib/render/blocks.ts), in every mode. So a render whose
// container cannot start is charged one block, in sandbox mode as in sandbox-gpu. In sandbox-gpu, the new ways a start
// fails are states of ViralFarm's machine (no card, a card index that is not there, the GPU image missing), never the
// customer's film.
//
//   RISK (passes): each state fails with a named reason, nothing is drawn, no container is left.
//   FAULT (medium) (fails now): a sandbox-gpu render whose container could not start (no such card) costs the customer a
//                 block. The same holds in sandbox mode (a missing image): consistent with the other mode, and stated
//                 here as one fault of lib/render's charging, not of the GPU commit alone.
//   FAULT (medium) (fails now): RENDER_GPU_IMAGE naming an image built before the commit (on this machine the software
//                 image viralfarm-worker:test, built 2026-12-04 18:12, before e5772fe): the worker fails at once
//                 ("ENGINE_BROWSER must be chrome or swiftshader, not gpu") but the driver process never exits (the
//                 page server openPage started is left listening), so the render runs to RENDER_TIMEOUT_MS (default 30
//                 minutes) and is charged a block every RENDER_BLOCK_SECONDS. First found as a 900 s test timeout.
//   RISK (passes): the GPU image in plain `sandbox` mode (no card) is refused as software, with a named reason.
//
// Skipped without Docker, NVIDIA's runtime, a card, the images viralfarm-worker:gpu-test and :test, or the database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { RenderTool, type RenderInfo } from '../lib/render';
import type { RenderRequest } from '../lib/runner';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { SAMPLE_BEATS, SAMPLE_FILM, sampleWords, toneWav } from './helpers/render-fixtures';

const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const SW_IMAGE = 'viralfarm-worker:test';
const PREFIX = 'vf-verify5-st-';
const BASE: Record<string, string> = { RENDER_BLOCK_SECONDS: '30', RENDER_USD_MICROS_PER_SECOND: '2000', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', JOB_CONTAINER_PREFIX: PREFIX, JOB_RENDER_CPUS: '4', JOB_RENDER_MEMORY_MB: '8192', RENDER_CONCURRENCY: '2' };

function skipReason(): string | null {
  const v = spawnSync('docker', ['info', '--format', '{{json .Runtimes}}'], { encoding: 'utf8', timeout: 30_000 });
  if (v.status !== 0) return 'no Docker daemon answers';
  if (!/"nvidia"/.test(v.stdout)) return 'Docker has no NVIDIA container runtime';
  if (spawnSync('nvidia-smi', ['-L'], { timeout: 20_000 }).status !== 0) return 'no NVIDIA card';
  for (const i of [GPU_IMAGE, SW_IMAGE]) if (spawnSync('docker', ['image', 'inspect', i], { timeout: 30_000 }).status !== 0) return `the image ${i} is not built`;
  return null;
}
function mine(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 30_000 });
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
}
function removeMine() { const n = mine(); if (n.length) spawnSync('docker', ['rm', '-f', '-v', ...n], { timeout: 120_000 }); return n; }

const why = skipReason();

describe.skipIf(!!why)(`sandbox-gpu: machine states and their cost${why ? ` - skipped: ${why}` : ''}`, () => {
  let t: LedgerTestDb;
  let ws: string;
  let creatorId: string;
  beforeAll(async () => {
    t = await createLedgerTestDb('verify5gpu');
    ({ creatorId } = await newCreator(t.pool));
    await purchaseCredits(t.pool, { creatorId, microCredits: 100_000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-verify5-gpu-'));
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.copyFileSync(SAMPLE_FILM, path.join(ws, 'film', 'film.js'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), toneWav(6.6));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(sampleWords()));
  }, 180_000);
  afterAll(async () => { await t?.drop(); if (ws) fs.rmSync(ws, { recursive: true, force: true }); removeMine(); });

  const req = (): RenderRequest => ({ kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: SAMPLE_BEATS, signal: new AbortController().signal });
  async function attempt(env: Record<string, string>) {
    const infos: RenderInfo[] = [];
    const tool = new RenderTool({ db: t.pool, env: { ...CREDITS_ENV, ...BASE, ...env }, onRendered: (i) => infos.push(i) });
    const r = await tool.render(req());
    const left = removeMine();
    return { r, info: infos[0], left };
  }

  it('RISK: no such card (RENDER_GPU_DEVICES=7): refused, named "not available", nothing drawn, no container left', async () => {
    const { r, info, left } = await attempt({ RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: GPU_IMAGE, RENDER_GPU_DEVICES: '7' });
    console.log('no card:', JSON.stringify({ ok: r.ok, cost: r.costMicroCredits, blocks: info.blocks, message: (r as { message?: string }).message?.slice(0, 300) }));
    expect(r.ok).toBe(false);
    expect((r as { refused: string }).refused).toBe('error');
    expect((r as { message: string }).message).toMatch(/graphics card .* not available on this machine/);
    expect(info.renderer).toBeNull();
    expect(left).toEqual([]);
  }, 300_000);

  // Day-2 pass (fork B): was "FAULT (medium): a sandbox-gpu render whose container never started (no such card) still
  // costs the customer a block"; closed by e7d9d94 (the box is started before block 1 is charged).
  it('a sandbox-gpu render whose container never started (no such card) costs the customer nothing', async () => {
    const { r, info } = await attempt({ RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: GPU_IMAGE, RENDER_GPU_DEVICES: '7' });
    // and the same in sandbox mode, for consistency: a missing worker image
    const s = await attempt({ WORKER_IMAGE: 'viralfarm-worker:verify5-no-such-tag' });
    console.log(`charged for a render that never started: sandbox-gpu (no card) ${r.costMicroCredits} micro-credits in ${info.blocks} block(s); sandbox (no image) ${s.r.costMicroCredits} in ${s.info.blocks} block(s): "${(s.r as { message?: string }).message?.slice(0, 200)}"`);
    expect(s.r.ok).toBe(false);
    expect(r.costMicroCredits, 'a render that could not start must not cost the customer').toBe(0);
    expect(s.r.costMicroCredits, 'nor in sandbox mode').toBe(0);
  }, 300_000);

  it('RISK: a wrong RENDER_GPU_IMAGE (a tag that does not exist) fails with a named reason, no container left', async () => {
    const { r, left } = await attempt({ RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:verify5-no-such-tag' });
    console.log('wrong image:', (r as { message?: string }).message?.slice(0, 300));
    expect(r.ok).toBe(false);
    expect((r as { message: string }).message).toMatch(/verify5-no-such-tag/);
    expect(left).toEqual([]);
  }, 300_000);

  it('RISK: the GPU image in plain sandbox mode (no card) is refused as software, with the reason', async () => {
    const { r, info, left } = await attempt({ WORKER_IMAGE: GPU_IMAGE });
    console.log('gpu image, sandbox mode:', JSON.stringify({ ok: r.ok, cost: r.costMicroCredits, message: (r as { message?: string }).message?.slice(0, 300) }));
    expect(r.ok).toBe(false);
    expect((r as { message: string }).message).toMatch(/software|llvmpipe/i);
    expect(info.mode).toBe('sandbox');
    expect(left).toEqual([]);
  }, 600_000);

  // Day-2 pass (fork B, docs/verification/day2-2026-12-05.md): was "FAULT (medium): RENDER_GPU_IMAGE naming an image older
  // than the commit (here the software image :test, built before it) ... hangs until RENDER_TIMEOUT_MS". Its fixture was
  // the machine's old :test image; :test is now built from this tree, knows gpu mode and draws on the card (measured: ok,
  // 4 blocks), so the test no longer had an old image. Rewritten with an image built on purpose from the tree before
  // e5772fe (WORKER_OLD_IMAGE, default viralfarm-v6b-old:test; skipped if absent). e7d9d94's driver exits as soon as it
  // has printed its result, whatever the image: the render must end at once and cost one block.
  // To build it: `mkdir -p tmp/old && git archive e5772fe^ engine worker package.json package-lock.json | tar -x -C tmp/old
  // && docker build -f tmp/old/worker/Dockerfile -t viralfarm-v6b-old:test tmp/old` (measured 2026-12-05: ended in 1 s, 1 block).
  const OLD_IMAGE = process.env.WORKER_OLD_IMAGE || 'viralfarm-v6b-old:test';
  const haveOld = spawnSync('docker', ['image', 'inspect', OLD_IMAGE], { timeout: 30_000 }).status === 0;
  it.skipIf(!haveOld)('RENDER_GPU_IMAGE naming an image older than the GPU mode: the worker reports the error and the render ends at once, one block charged', async () => {
    const t0 = Date.now();
    const { r, info, left } = await attempt({ RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: OLD_IMAGE, RENDER_TIMEOUT_MS: '100000' });
    const took = Math.round((Date.now() - t0) / 1000);
    console.log('pre-GPU image in sandbox-gpu:', JSON.stringify({ ok: r.ok, took_s: took, blocks: info.blocks, cost: r.costMicroCredits, message: (r as { message?: string }).message?.slice(0, 300) }));
    expect(r.ok).toBe(false);
    expect((r as { message?: string }).message).toMatch(/ENGINE_BROWSER/);
    expect(left).toEqual([]);
    expect(took).toBeLessThan(60);
    expect(info.blocks).toBeLessThanOrEqual(1);
  }, 400_000);
});
