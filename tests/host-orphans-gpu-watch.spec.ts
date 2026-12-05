// Fix round 6 (docs/handover/fix-render-6.md): a job container does not outlive the process that started it, and a
// container with the graphics card cannot take the host's memory through the card.
//
//   1. The owner label and the sweep (lib/host sweepOrphans): a job container whose owner process on this machine has
//      ended is removed; one whose owner lives, and one without the label (an older control plane's), are not.
//   2. The lease: a container started by a process that then EXITS NORMALLY (not killed) is gone within seconds.
//      (A SIGKILLed owner: the Verifier's tests/render-verify-tool-orphan.spec.ts.)
//   3. The card's watchdog (lib/host/gpuwatch.ts), with the card:
//      - textures past the card's memory in a 1 GB container: the host's available memory falls by no more than the
//        container's limit + 1 GB (the Verifier's bound), the container's notes name the watchdog. The page itself is
//        not expected to survive: its GPU process is killed, and what Chrome then holds in the container is the
//        container's own memory, under its limit.
//      - the host's memory under JOB_GPU_HOST_RESERVE_MB: the container is destroyed, with a note.
//
// Docker parts need the image WORKER_TEST_IMAGE (default viralfarm-worker:test); card parts need NVIDIA's runtime, a
// card and WORKER_GPU_TEST_IMAGE (default viralfarm-worker:gpu-test). Each container carries the prefix vf-fix6-t-.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { describe, it, expect, afterAll } from 'vitest';
import { DockerHost, ownerGone, ownerId, OWNER_LABEL, sweepOrphans } from '../lib/host';

const ROOT = path.resolve(__dirname, '..');
const IMAGE = process.env.WORKER_TEST_IMAGE || 'viralfarm-worker:test';
const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const PREFIX = 'vf-fix6-t-';
const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 });
const mine = () => sh('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}']).stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
const exists = (name: string) => sh('docker', ['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']).stdout.trim() === name;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dockerSkip(): string | null {
  if (sh('docker', ['version']).status !== 0) return 'no Docker daemon answers';
  if (sh('docker', ['image', 'inspect', IMAGE]).status !== 0) return `the image ${IMAGE} is not built`;
  return null;
}
function gpuSkip(): string | null {
  const d = dockerSkip();
  if (d) return d;
  if (!/"nvidia"/.test(sh('docker', ['info', '--format', '{{json .Runtimes}}']).stdout)) return 'Docker has no NVIDIA container runtime';
  if (sh('nvidia-smi', ['-L']).status !== 0) return 'no NVIDIA card';
  if (sh('docker', ['image', 'inspect', GPU_IMAGE]).status !== 0) return `the image ${GPU_IMAGE} is not built`;
  if (availableMb() < 12_000) return 'less than 12 GB of host memory available';
  return null;
}
function availableMb(): number {
  const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
  return m ? Math.round(Number(m[1]) / 1024) : 0;
}
function cardFreeMb(): number {
  return Number(sh('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits']).stdout.trim().split('\n')[0]) || 0;
}

afterAll(() => { const n = mine(); if (n.length) sh('docker', ['rm', '-f', '-v', ...n]); });

describe.skipIf(!!dockerSkip())('a job container does not outlive its owner', () => {
  it('the sweep removes a container whose owner process has ended, and keeps a live owner\'s and an unlabelled one', async () => {
    // an owner that has ended: a short process's id and start time, read while it ran
    const p = spawn('sleep', ['30']);
    await sleep(200);
    const dead = ownerId(p.pid!);
    p.kill('SIGKILL');
    await new Promise((r) => p.on('exit', r));
    await sleep(200);
    expect(ownerGone(dead)).toBe(true);
    expect(ownerGone(ownerId())).toBe(false);
    expect(ownerGone(`another-machine/1/1`)).toBe(false);
    const run = (name: string, labels: string[]) => {
      const r = sh('docker', ['run', '-d', '--rm', '--name', name, '--label', 'viralfarm.role=job-container', ...labels.flatMap((l) => ['--label', l]), '--network', 'none', '--entrypoint', 'sleep', IMAGE, '120']);
      expect(r.status, r.stderr).toBe(0);
    };
    const tag = Math.random().toString(16).slice(2, 8);
    run(`${PREFIX}dead-${tag}`, [`${OWNER_LABEL}=${dead}`]);
    run(`${PREFIX}live-${tag}`, [`${OWNER_LABEL}=${ownerId()}`]);
    run(`${PREFIX}none-${tag}`, []);
    const removed = await sweepOrphans();
    expect(removed).toContain(`${PREFIX}dead-${tag}`);
    expect(removed.filter((n) => n.startsWith(PREFIX))).toEqual([`${PREFIX}dead-${tag}`]);
    await sleep(1000);
    expect([exists(`${PREFIX}dead-${tag}`), exists(`${PREFIX}live-${tag}`), exists(`${PREFIX}none-${tag}`)]).toEqual([false, true, true]);
  }, 120_000);

  it('the lease: the container of a process that exits normally is gone within seconds, the job\'s processes with it', async () => {
    const script = path.join(os.tmpdir(), `vf-fix6-lease-${process.pid}.mts`);
    fs.writeFileSync(script, `import { DockerHost } from ${JSON.stringify(path.join(ROOT, 'lib', 'host', 'index.ts'))};
const c = await new DockerHost().start({ jobId: 'lease', namePrefix: ${JSON.stringify(PREFIX)}, image: ${JSON.stringify(IMAGE)} });
void c.run(['sleep', '600'], { timeoutMs: 600_000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));
process.stdout.write('BOX ' + c.name + '\\n');
process.exit(0);
`);
    try {
      const r = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
      const name = /BOX (\S+)/.exec(r.stdout)?.[1];
      expect(name, r.stderr).toBeTruthy();
      let gone = false;
      for (let i = 0; i < 20 && !gone; i++) { await sleep(500); gone = !exists(name!); }
      expect(gone).toBe(true);
    } finally { fs.rmSync(script, { force: true }); }
  }, 180_000);
});

/** In the container, as the job's user: the engine's gpu browser, one page allocating textures. Survives the page's crash. */
const TEXTURES = String.raw`
import { createRequire } from 'node:module';
const { chromium } = createRequire('/app/package.json')('playwright-core');
const { launchOptions } = await import('/app/engine/tools/page.mjs');
const mb = Number(process.argv[2]);
const o = launchOptions('gpu');
const b = await chromium.launch({ ...o, env: { ...process.env, HOME: '/tmp' } });
const p = await b.newPage();
const r = await p.evaluate(async (mb) => {
  const c = document.createElement('canvas'), gl = c.getContext('webgl2');
  const e = gl.getExtension('WEBGL_debug_renderer_info'), ren = gl.getParameter(e.UNMASKED_RENDERER_WEBGL);
  const N = 2048, data = new Uint8Array(N * N * 4); for (let i = 0; i < data.length; i++) data[i] = i & 255;
  const keep = []; let got = 0, err = 0;
  while (got < mb) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.clearColor(0.3, 0.2, 0.1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    err = gl.getError(); if (err || gl.isContextLost()) break;
    keep.push(t, fb); got += 16;
  }
  window.keep = keep;
  return { ren, got, err, lost: gl.isContextLost() };
}, mb).catch((e) => ({ crashed: String(e && e.message || e).slice(0, 200) }));
console.log(JSON.stringify(r));
await new Promise((res) => setTimeout(res, 5000));
await b.close().catch(() => {});`;

describe.skipIf(!!gpuSkip())('the graphics card\'s memory watchdog', () => {
  it('textures past the card\'s memory in a 1 GB container: the host loses no more than the limit + 1 GB; the watchdog says what it did', async () => {
    const LIMIT_MB = 1024;
    const c = await new DockerHost().start({ jobId: 'gpumem', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: LIMIT_MB } });
    try {
      const ask = cardFreeMb() + 3072;
      const before = availableMb();
      let lowest = before;
      const timer = setInterval(() => { lowest = Math.min(lowest, availableMb()); }, 250);
      let r;
      try {
        r = await c.run(['node', '--input-type=module', '-', String(ask)], { stdin: TEXTURES, cwd: '/app', timeoutMs: 240_000 }).catch((e: Error) => ({ stdout: '', stderr: e.message }));
      } finally { clearInterval(timer); }
      const fell = before - lowest;
      console.log(`asked ${ask} MiB; page: ${r.stdout.trim().split('\n').pop()}; host MemAvailable fell by ${fell} MiB; notes: ${JSON.stringify(c.notes)}`);
      expect(fell).toBeLessThanOrEqual(LIMIT_MB + 1024);
      expect((c.notes ?? []).join(' ')).toMatch(/JOB_GPU_CARD_RESERVE_MB/);
    } finally { await c.destroy(); }
  }, 400_000);

  it('the host\'s available memory under JOB_GPU_HOST_RESERVE_MB: the container with the card is destroyed, with a note', async () => {
    const was = process.env.JOB_GPU_HOST_RESERVE_MB;
    process.env.JOB_GPU_HOST_RESERVE_MB = String(availableMb() + 100_000);
    let c!: Awaited<ReturnType<DockerHost["start"]>>;
    try { c = await new DockerHost().start({ jobId: 'gpuhost', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 1, memoryMb: 1024 } }); }
    finally { if (was === undefined) delete process.env.JOB_GPU_HOST_RESERVE_MB; else process.env.JOB_GPU_HOST_RESERVE_MB = was; }
    let gone = false;
    for (let i = 0; i < 20 && !gone; i++) { await sleep(250); gone = !exists(c.name); }
    expect(gone).toBe(true);
    expect((c.notes ?? []).join(' ')).toMatch(/JOB_GPU_HOST_RESERVE_MB/);
  }, 120_000);
});
