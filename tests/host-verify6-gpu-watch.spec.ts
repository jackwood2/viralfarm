// Verifier, day-2 pass (docs/verification/day2-2026-12-05.md, fork B): attacks on the graphics card's memory watchdog
// (lib/host/gpuwatch.ts, e7d9d94), the answer to F1 of docs/verification/sandbox-gpu-2026-12-04.md ("a film's WebGL
// textures past the card's memory take the host's memory outside the container's limit").
//
// The watchdog samples: every JOB_GPU_WATCH_MS (200) it reads the card's free memory with nvidia-smi and, under
// JOB_GPU_CARD_RESERVE_MB (1024), kills the watched container's processes that NVML lists on the card. It runs on the
// event loop of the process that started the container.
//
//   1. Without the card (a stand-in nvidia-smi on PATH, GpuWatch alone):
//      RISK (passes): the card's memory unreadable during a watch: the container is destroyed (fails closed).
//      FAULT (low) (fails now): the card under the reserve and the list of processes on the card unreadable (nvidia-smi
//                 -q fails): nothing is killed and nothing destroyed, however long it lasts; it fails OPEN, unlike the
//                 unreadable free memory. The same happens when the container's process on the card is listed but not
//                 recognised as the container's (its control group in another form).
//   2. With the card (Docker, NVIDIA's runtime, viralfarm-worker:gpu-test), containers started by lib/host:
//      FAULT (medium) (fails now): a film that asks for the card's free memory plus 3 GB in one burst (texStorage2D, no
//                 upload: the driver commits it at once) spills to the host at about 6.5 GB/s; the watchdog acts about
//                 0.3 s later. Measured 2026-12-05: host MemAvailable fell 1951 MiB while the container's own memory
//                 peaked at 192 MiB of its 1 GB limit (by hand, ask +4 GB); 2764 MiB when the watchdog's process had
//                 short event-loop stalls. The limit is not what bounds a job's use of host memory: the rate of the
//                 driver times the watchdog's delay is.
//      FAULT (medium) (fails now): two jobs on one card (nothing in lib/host or lib/render keeps a second job off it):
//                 one film fills the card and the OTHER job's processes on the card are killed too; that job's render
//                 fails and its customer pays for the blocks it used.
//      RISK (passes): the process that started a container with the card is SIGKILLed while its page holds textures:
//                 the container is gone within 10 s (the lease), and the textures with it.
//
// Memory safety: each card test checks the host has 14 GB available first and asks at most the card's free memory
// plus 3 GB; a sampler destroys the containers if the host falls under 9 GB. Containers carry the prefix vf-v6b-.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { describe, it, expect, afterAll } from 'vitest';
import { DockerHost, GpuWatch, type GpuWatchConfig, type JobContainer } from '../lib/host';

const ROOT = path.resolve(__dirname, '..');
const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const PREFIX = 'vf-v6b-';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 });
const availableMb = () => Math.round(Number(/MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))![1]) / 1024);
const cardFreeMb = () => Number(sh('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits']).stdout.trim().split('\n')[0]) || 0;
const mine = () => sh('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}']).stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
/** True if NVML lists a process on the card whose control group names the container `id`. */
function onCard(id: string): boolean {
  const pids = [...sh('nvidia-smi', ['-q', '-d', 'PIDS']).stdout.matchAll(/Process ID\s*:\s*(\d+)/g)].map((m) => m[1]);
  return pids.some((p) => { try { return fs.readFileSync(`/proc/${p}/cgroup`, 'utf8').includes(id); } catch { return false; } });
}
const exists = (name: string) => sh('docker', ['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']).stdout.trim() === name;
afterAll(() => { const n = mine(); if (n.length) sh('docker', ['rm', '-f', '-v', ...n]); });

// ---------------------------------------------------------------------------------------------------
// 1. GpuWatch with a stand-in nvidia-smi
// ---------------------------------------------------------------------------------------------------

/** A folder holding an `nvidia-smi` that prints `free` for the memory query and does `pids` for `-q -d PIDS`. */
function fakeSmi(free: string, pids: 'fail' | 'none'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v6b-smi-'));
  const f = path.join(dir, 'nvidia-smi');
  fs.writeFileSync(f, `#!/bin/sh
case "$*" in
  *memory.free*) ${free === 'fail' ? 'exit 9' : `echo "${free}"; exit 0`} ;;
  *PIDS*) ${pids === 'fail' ? 'echo "Unable to determine the device handle" >&2; exit 15' : 'echo "    Processes                             : None"; exit 0'} ;;
esac
exit 1
`, { mode: 0o755 });
  return dir;
}
const CFG: GpuWatchConfig = { cardReserveMb: 1024, hostReserveMb: 0, intervalMs: 50 };
function watched(id = 'a'.repeat(64)) {
  const w = { destroyed: 0, notes: [] as string[] };
  return { w, entry: { id, name: `${PREFIX}fake`, user: '1001:1001', cfg: CFG, note: (t: string) => { w.notes.push(t); }, destroy: async () => { w.destroyed += 1; } } };
}

describe('the watchdog alone, with a stand-in nvidia-smi', () => {
  it('RISK: the card\'s memory cannot be read during a watch: the container is destroyed, with a note', async () => {
    const dir = fakeSmi('fail', 'none');
    try {
      const g = new GpuWatch({ PATH: `${dir}:/usr/bin:/bin` });
      const { w, entry } = watched();
      g.add(entry);
      await g.look();
      expect(w.destroyed).toBe(1);
      expect(w.notes.join(' ')).toMatch(/could not be read/);
      expect(g.size).toBe(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('FAULT (low): the card under the reserve and the processes on it cannot be listed (nvidia-smi -q fails): the watched container is never killed nor destroyed: the watchdog fails open', async () => {
    const dir = fakeSmi('40', 'fail');
    try {
      const g = new GpuWatch({ PATH: `${dir}:/usr/bin:/bin` });
      const { w, entry } = watched();
      g.add(entry);
      // 5 s of looks (the watchdog's own rule: 3 s under the reserve destroys a container that holds the card)
      const end = Date.now() + 5000;
      while (Date.now() < end) { await g.look(); await sleep(50); }
      g.remove(entry.id);
      // fails closed, as for an unreadable free memory: the card cannot be bounded, so the container must not run on
      expect(w.destroyed, `notes: ${JSON.stringify(w.notes)}`).toBeGreaterThan(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------------
// 2. With the card
// ---------------------------------------------------------------------------------------------------

function gpuSkip(): string | null {
  if (sh('docker', ['version']).status !== 0) return 'no Docker daemon answers';
  if (!/"nvidia"/.test(sh('docker', ['info', '--format', '{{json .Runtimes}}']).stdout)) return 'Docker has no NVIDIA container runtime';
  if (sh('nvidia-smi', ['-L']).status !== 0) return 'no NVIDIA card';
  if (sh('docker', ['image', 'inspect', GPU_IMAGE]).status !== 0) return `the image ${GPU_IMAGE} is not built`;
  if (availableMb() < 14_000) return 'less than 14 GB of host memory available';
  return null;
}

/**
 * In the container, as the job's user: the engine's gpu browser, one page. mode `burst`: textures of `mb` MiB made with
 * texStorage2D in one loop (no upload), then each cleared; `hold`: `mb` MiB of textures made and cleared 16 MiB at a
 * time. Then it holds them `hold` seconds. Prints `READY <renderer>` before allocating, `RESULT <json>` after.
 */
const PAGE = String.raw`
import { createRequire } from 'node:module';
const { chromium } = createRequire('/app/package.json')('playwright-core');
const { launchOptions } = await import('/app/engine/tools/page.mjs');
const [mode, mb, hold] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const o = launchOptions('gpu');
const b = await chromium.launch({ ...o, env: { ...process.env, HOME: '/tmp' } });
const p = await b.newPage();
const ren = await p.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const e = gl.getExtension('WEBGL_debug_renderer_info'); return gl.getParameter(e.UNMASKED_RENDERER_WEBGL); });
console.log('READY ' + ren);
const r = await p.evaluate(async ([mode, mb, hold]) => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const ts = []; let got = 0;
  if (mode === 'burst') {
    while (got < mb) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4096, 4096); ts.push(t); got += 64; }
  }
  else {
    while (got < mb) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 2048, 2048); ts.push(t); got += 16; }
  }
  for (const t of ts) { const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); gl.clearColor(0.3, 0.2, 0.1, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
  gl.finish();
  window.keep = ts;
  const lostBefore = gl.isContextLost();
  await new Promise((res) => setTimeout(res, hold * 1000));
  return { got, lostBefore, lostAfter: gl.isContextLost() };
}, [mode, mb, hold]).catch((e) => ({ crashed: String(e && e.message || e).slice(0, 160) }));
console.log('RESULT ' + JSON.stringify(r));
await b.close().catch(() => {});`;

const runPage = (c: JobContainer, mode: string, mb: number, hold: number) =>
  c.run(['node', '--input-type=module', '-', mode, String(mb), String(hold)], { stdin: PAGE, cwd: '/app', timeoutMs: 180_000 })
    .then((r) => r.stdout.toString(), (e: Error) => `ERROR ${e.message}`);

/** Samples the host's MemAvailable every 20 ms; destroys `boxes` if it falls under 9 GB. */
function sampler(boxes: JobContainer[]) {
  const before = availableMb();
  let lowest = before;
  const t = setInterval(() => {
    const a = availableMb();
    lowest = Math.min(lowest, a);
    if (a < 9000) for (const b of boxes) void b.destroy();
  }, 20);
  return { before, stop: () => { clearInterval(t); return before - lowest; } };
}
function cgroupPeakMb(c: JobContainer): number {
  return Math.round(Number(sh('docker', ['exec', c.name, 'cat', '/sys/fs/cgroup/memory.peak']).stdout.trim() || 0) / 1048576);
}

const gpuWhy = gpuSkip();
describe.skipIf(!!gpuWhy)(`the watchdog with the card${gpuWhy ? ` - skipped: ${gpuWhy}` : ''}`, () => {
  it('FAULT (medium): a film asks for the card\'s free memory plus 3 GB in one burst: the host loses more than 1 GB beyond what the container\'s memory limit counts before the watchdog acts', async () => {
    const LIMIT_MB = 1024;
    const c = await new DockerHost().start({ jobId: 'burst', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: LIMIT_MB } });
    try {
      const ask = cardFreeMb() + 3072;
      const s = sampler([c]);
      const out = await runPage(c, 'burst', ask, 5);
      const fell = s.stop();
      const cg = cgroupPeakMb(c);
      console.log(`[host-verify6] burst: asked ${ask} MiB; ${out.split('\n').filter((l) => /READY|RESULT|ERROR/.test(l)).join(' | ')}; host MemAvailable fell ${fell} MiB; container cgroup peak ${cg} MiB of ${LIMIT_MB}; notes ${JSON.stringify(c.notes)}`);
      expect(out).toMatch(/READY .*NVIDIA/);
      expect((c.notes ?? []).join(' ')).toMatch(/JOB_GPU_CARD_RESERVE_MB/);
      // what the host lost beyond the container's own counted memory: bounded by the limit's slack, 1 GB, at most
      expect(fell - cg, `host fell ${fell} MiB, container counted ${cg} MiB`).toBeLessThanOrEqual(1024);
    } finally { await c.destroy(); }
  }, 300_000);

  it('FAULT (medium): two jobs on one card: one film fills it and the other job\'s processes on the card are killed too (its render fails, its customer pays)', async () => {
    const host = new DockerHost();
    const innocent = await host.start({ jobId: 'innocent', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: 2048 } });
    const hostile = await host.start({ jobId: 'hostile', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: 1024 } });
    try {
      const s = sampler([innocent, hostile]);
      // the innocent job: 256 MiB of textures, held 25 s (a render's working set); the hostile one starts 6 s later
      const a = runPage(innocent, 'hold', 256, 25);
      await sleep(6000);
      const b = runPage(hostile, 'burst', cardFreeMb() + 2048, 5);
      const [oa, ob] = await Promise.all([a, b]);
      const fell = s.stop();
      console.log(`[host-verify6] two jobs: innocent ${oa.split('\n').filter((l) => /READY|RESULT|ERROR/.test(l)).join(' | ')}; notes ${JSON.stringify(innocent.notes)} | hostile ${ob.split('\n').filter((l) => /RESULT|ERROR/.test(l)).join(' | ')}; notes ${JSON.stringify(hostile.notes)}; host fell ${fell} MiB`);
      expect(oa).toMatch(/READY .*NVIDIA/);
      expect((hostile.notes ?? []).join(' ')).toMatch(/JOB_GPU_CARD_RESERVE_MB/);
      // the claim: a job is ended for what IT does to the card, not for what another job does
      expect(innocent.notes ?? [], 'the innocent job was killed for the other job\'s textures').toEqual([]);
      expect(oa).toMatch(/"lostAfter":false/);
    } finally { await Promise.all([innocent.destroy(), hostile.destroy()]); }
  }, 300_000);

  it('RISK: a machine where the card\'s memory cannot be read (nvidia-smi fails): no container with the card is started', async () => {
    const dir = fakeSmi('fail', 'fail');
    const was = process.env.PATH;
    process.env.PATH = `${dir}:${was}`;
    try {
      const before = mine();
      await expect(new DockerHost().start({ jobId: 'unread', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 1, memoryMb: 1024 } }))
        .rejects.toThrow(/cannot be read/);
      expect(mine()).toEqual(before);
    } finally { process.env.PATH = was; fs.rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it('RISK: the process that started a container with the card is SIGKILLed while the page holds textures: the container is gone within 10 s', async () => {
    const script = path.join(os.tmpdir(), `vf-v6b-owner-${process.pid}.mts`);
    fs.writeFileSync(script, `import { DockerHost } from ${JSON.stringify(path.join(ROOT, 'lib', 'host', 'index.ts'))};
const PAGE = ${JSON.stringify(PAGE)};
const c = await new DockerHost().start({ jobId: 'owner', namePrefix: ${JSON.stringify(PREFIX)}, image: ${JSON.stringify(GPU_IMAGE)}, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: 2048 } });
process.stdout.write('BOX ' + c.name + '\\n');
const r = await c.run(['node', '--input-type=module', '-', 'hold', '512', '120'], { stdin: PAGE, cwd: '/app', timeoutMs: 300_000 }).catch((e) => ({ stdout: String(e) }));
`);
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let said = '';
      child.stdout.on('data', (b: Buffer) => { said += b.toString(); });
      for (let i = 0; i < 120 && !/BOX \S+/.test(said); i++) await sleep(500);
      const name = /BOX (\S+)/.exec(said)?.[1];
      expect(name).toBeTruthy();
      const id = sh('docker', ['inspect', '--format', '{{.Id}}', name!]).stdout.trim();
      // wait until NVML lists a process of that container on the card (the page holds its textures)
      for (let i = 0; i < 60 && !onCard(id); i++) await sleep(500);
      const held = onCard(id);
      child.kill('SIGKILL');
      let gone = false;
      for (let i = 0; i < 40 && !gone; i++) { await sleep(250); gone = !exists(name!); }
      await sleep(1000);
      console.log(`[host-verify6] owner SIGKILLed: container held the card: ${held}; container gone: ${gone}; still on the card after: ${onCard(id)}`);
      expect(held).toBe(true);
      expect(gone).toBe(true);
      expect(onCard(id)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      fs.rmSync(script, { force: true });
    }
  }, 240_000);
});
