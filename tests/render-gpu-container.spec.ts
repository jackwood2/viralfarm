// The job container on the graphics card: RENDER_MODE=sandbox-gpu (docs/research/render-gpu-container-2026-12-04.md).
//
//   1. Without Docker: sandbox-gpu is reached only by exactly RENDER_MODE=sandbox-gpu; the default sandbox mode starts
//      its container exactly as before (the docker arguments compared with a copy of the function before the change,
//      and the start options the render tool passes); the gpu option adds only its stated arguments;
//      worker/Dockerfile.gpu is worker/Dockerfile but for its marked lines; the renderer rule refuses software.
//   2. With Docker, NVIDIA's container runtime, a card and the image viralfarm-worker:gpu-test (WORKER_GPU_TEST_IMAGE;
//      skipped with the reason otherwise): lib/host's container with the card has no network (reaching out fails), no
//      capability, no host socket; its browser reports the card; a card that is not there fails at start; and the
//      sample film's draft rendered through lib/render in sandbox-gpu mode, drawn on the card.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { DockerHost, gpuArgs, hostConfig, startArgs, HostError, type ContainerLimits, type HostConfig, type JobContainer, type StartOptions, type WorkerHost } from '../lib/host';
import { readRenderConfig, RenderTool, type RenderInfo, type RenderJob } from '../lib/render';
import type { RenderRequest } from '../lib/runner';
import { gpuRendererProblem } from '../worker/page.mjs';
import { createLedgerTestDb, ENV as CREDITS_ENV, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { ROOT, SAMPLE_BEATS, SAMPLE_FILM, sampleWords, toneWav } from './helpers/render-fixtures';

const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const PREFIX = 'vf-test-gpu-';
const BASE_ENV: Record<string, string> = { RENDER_BLOCK_SECONDS: '30', RENDER_USD_MICROS_PER_SECOND: '2000', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90' };

function gpuSkipReason(): string | null {
  const v = spawnSync('docker', ['info', '--format', '{{json .Runtimes}}'], { encoding: 'utf8', timeout: 30_000 });
  if (v.status !== 0) return 'no Docker daemon answers';
  if (!/"nvidia"/.test(v.stdout)) return 'Docker has no NVIDIA container runtime';
  const n = spawnSync('nvidia-smi', ['-L'], { encoding: 'utf8', timeout: 20_000 });
  if (n.status !== 0 || !/GPU \d/.test(n.stdout)) return 'no NVIDIA card (nvidia-smi)';
  if (spawnSync('docker', ['image', 'inspect', GPU_IMAGE], { timeout: 30_000 }).status !== 0) return `the image ${GPU_IMAGE} is not built (docker build -f worker/Dockerfile.gpu -t ${GPU_IMAGE} .)`;
  return null;
}
function removeGpuContainers() {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 30_000 });
  const names = r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
  if (names.length) spawnSync('docker', ['rm', '-f', '-v', ...names], { timeout: 120_000 });
  return names;
}

// ---------------------------------------------------------------------------------------------------
// 1. Without Docker
// ---------------------------------------------------------------------------------------------------

/** lib/host's startArgs as it was before the gpu option, copied verbatim: the default must not have moved. */
function startArgsBefore(name: string, jobId: string, image: string, limits: ContainerLimits, cfg: HostConfig, env: [string, string][], stage?: string): string[] {
  const [uid, gid] = cfg.user.split(':');
  const fsOpts = 'rw,nosuid,nodev,noexec';
  return [
    'run', '-d', '--rm', '--name', name,
    '--label', 'viralfarm.role=job-container', '--label', `viralfarm.job=${jobId}`,
    ...(stage ? ['--label', `viralfarm.stage=${stage}`] : []),
    '--pull', 'never',
    '--init',
    '--user', `${65534}:${65534}`,
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--network', 'none',
    '--ipc', 'private',
    '--cgroupns', 'private',
    '--cpus', String(limits.cpus),
    '--memory', `${limits.memoryMb}m`, '--memory-swap', `${limits.memoryMb}m`,
    '--pids-limit', String(limits.pids),
    '--shm-size', `${limits.shmMb}m`,
    '--tmpfs', `${cfg.workDir}:${fsOpts},size=${limits.workDiskMb}m,nr_inodes=${limits.workFiles},mode=0700,uid=${uid},gid=${gid}`,
    '--tmpfs', `/tmp:${fsOpts},size=${limits.tmpDiskMb}m,mode=1777`,
    '--ulimit', 'core=0',
    '--hostname', 'job',
    '--workdir', cfg.workDir,
    '-e', 'HOME=/tmp',
    ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '--entrypoint', 'sleep',
    image, String(limits.maxSeconds),
  ];
}

/** A worker host that records what it was asked to start and starts nothing. */
class RecordingHost implements WorkerHost {
  readonly kind = 'recording';
  asked: StartOptions[] = [];
  async start(o: StartOptions): Promise<JobContainer> { this.asked.push(o); throw new Error('recorded, not started'); }
}
function job(): RenderJob {
  return { id: randomUUID(), kind: 'draft', scale: 0.5, fps: 15, chunkFrames: 30, drawEvery: 1, filmFiles: new Map(), entry: 'film.js', audio: { name: 'a.wav', data: Buffer.alloc(0) }, words: [], wordsBytes: Buffer.alloc(0), beats: [], hookEnd: 1, outDir: os.tmpdir() };
}
/** What the render tool asks lib/host for, in the mode `env` sets. */
async function startOptionsFor(env: Record<string, string>): Promise<StartOptions> {
  const host = new RecordingHost();
  const t = new RenderTool({ db: {} as never, env, host });
  // the box is started by openBox, before block 1 is charged (fix round 6, F4)
  const open = (t as unknown as { openBox: (j: RenderJob, c: ReturnType<typeof readRenderConfig>) => Promise<unknown> }).openBox(job(), readRenderConfig(env));
  await expect(open).rejects.toThrow(/recorded, not started/);
  expect(host.asked).toHaveLength(1);
  return host.asked[0];
}

describe('sandbox-gpu: reached only by its exact name; the default unchanged', () => {
  it('only RENDER_MODE=sandbox-gpu selects it; it needs RENDER_GPU_IMAGE; GPU settings alone change nothing', () => {
    const gpuEnv = { ...BASE_ENV, RENDER_GPU_IMAGE: GPU_IMAGE, RENDER_GPU_DEVICES: '0', RENDER_GPU_RENDERER: 'NVIDIA' };
    expect(readRenderConfig({ ...gpuEnv, RENDER_MODE: 'sandbox-gpu' })).toMatchObject({ mode: 'sandbox-gpu', gpu: { image: GPU_IMAGE, devices: '0', renderers: ['NVIDIA'] } });
    expect(readRenderConfig({ ...BASE_ENV, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: GPU_IMAGE }).gpu).toEqual({ image: GPU_IMAGE, devices: 'all', renderers: ['NVIDIA'] });
    // every GPU setting given, but not the mode: the plain sandbox, no card
    for (const mode of [undefined, '', 'sandbox']) expect(readRenderConfig({ ...gpuEnv, ...(mode === undefined ? {} : { RENDER_MODE: mode }) })).toMatchObject({ mode: 'sandbox', gpu: null });
    for (const m of ['SANDBOX-GPU', 'sandbox_gpu', 'sandboxgpu', 'gpu', 'sandbox-gpu-test-only', 'sandbox gpu', 'local-gpu', 'sandbox,sandbox-gpu']) {
      expect(() => readRenderConfig({ ...gpuEnv, RENDER_MODE: m })).toThrow(/RENDER_MODE must be/);
    }
    expect(() => readRenderConfig({ ...BASE_ENV, RENDER_MODE: 'sandbox-gpu' })).toThrow(/RENDER_GPU_IMAGE is not set/);
    expect(() => readRenderConfig({ ...gpuEnv, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_DEVICES: '0,1' })).toThrow(/RENDER_GPU_DEVICES/);
    expect(() => readRenderConfig({ ...gpuEnv, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_RENDERER: ';rm' })).toThrow(/RENDER_GPU_RENDERER/);
  });

  it('without the gpu option the docker arguments are exactly what they were before it existed; with it, only --gpus and the socket mask are added', () => {
    const cfgs = [hostConfig({}), hostConfig({ JOB_CPUS: '8', JOB_MEMORY_MB: '8192', WORKER_USER: '1001:1001' }, 'render')];
    const envs: [string, string][][] = [[], [['ENGINE_BROWSER', 'gpu'], ['X', '1']]];
    for (const cfg of cfgs) for (const env of envs) for (const stage of [undefined, 'render']) {
      const before = startArgsBefore('vf-job-a-1', 'a', 'viralfarm-worker:test', cfg.limits, cfg, env, stage);
      expect(startArgs('vf-job-a-1', 'a', 'viralfarm-worker:test', cfg.limits, cfg, env, stage)).toEqual(before);
      expect(startArgs('vf-job-a-1', 'a', 'viralfarm-worker:test', cfg.limits, cfg, env, stage, undefined)).toEqual(before);
      const withGpu = startArgs('vf-job-a-1', 'a', 'viralfarm-worker:test', cfg.limits, cfg, env, stage, {});
      const at = before.indexOf('--entrypoint');
      expect(withGpu).toEqual([...before.slice(0, at), ...gpuArgs({}), ...before.slice(at)]);
    }
    expect(gpuArgs({})).toEqual(['--gpus', 'all,capabilities=graphics', '--tmpfs', '/run/nvidia-persistenced:ro,nosuid,nodev,noexec,size=1k,mode=0555']);
    expect(gpuArgs({ devices: '1' })[1]).toBe('device=1,capabilities=graphics');
    for (const bad of ['0,1', 'all,capabilities=compute', '"device=0"', '-1', 'x']) expect(() => gpuArgs({ devices: bad })).toThrow(HostError);
    // nothing in the gpu arguments widens the container: no capability, device, privilege, network or host path
    expect(gpuArgs({}).join(' ')).not.toMatch(/--privileged|--cap-add|--device(?!s)|--network|--volume|-v |--mount|--security-opt|--ipc|--pid/);
  });

  it('the render tool starts the default container exactly as before, and the card only in sandbox-gpu', async () => {
    // the render container's own lifetime is the render's and the probe's time limits plus ten minutes, when that is
    // shorter than JOB_RENDER_MAX_SECONDS (fix round 6: a container this process lost cannot outlive the render)
    const limits = { ...hostConfig({}, 'render').limits, maxSeconds: Math.min(hostConfig({}, 'render').limits.maxSeconds, (30 * 60 + 10 * 60) + 600) };
    const plain = await startOptionsFor({ ...BASE_ENV, WORKER_IMAGE: 'viralfarm-worker:test', RENDER_GPU_IMAGE: GPU_IMAGE });
    expect(plain).toEqual({ jobId: plain.jobId, namePrefix: 'vf-job-', stage: 'render', image: 'viralfarm-worker:test', limits });
    expect(plain).not.toHaveProperty('gpu');
    expect(plain).not.toHaveProperty('env');
    const gpu = await startOptionsFor({ ...BASE_ENV, WORKER_IMAGE: 'viralfarm-worker:test', RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: GPU_IMAGE });
    expect(gpu).toEqual({ jobId: gpu.jobId, namePrefix: 'vf-job-', stage: 'render', image: GPU_IMAGE, limits, gpu: { devices: 'all' }, env: { ENGINE_BROWSER: 'gpu', ENGINE_GPU_RENDERER: 'NVIDIA' } });
  });

  it('worker/Dockerfile.gpu is worker/Dockerfile but for its header and the lines under "# GPU:"', () => {
    const plain = fs.readFileSync(path.join(ROOT, 'worker', 'Dockerfile'), 'utf8').split('\n');
    const gpu = fs.readFileSync(path.join(ROOT, 'worker', 'Dockerfile.gpu'), 'utf8').split('\n');
    const from = (l: string[]) => l.slice(l.findIndex((x) => x.startsWith('FROM ')));
    // drop each "# GPU:" comment block and the one instruction under it, and the instruction they replace in the plain file
    const strip = (l: string[]) => { const out: string[] = []; for (let i = 0; i < l.length; i++) { if (l[i].startsWith('# GPU:')) { while (l[i].startsWith('# GPU:')) i++; continue; } out.push(l[i]); } return out; };
    const g = strip(from(gpu));
    const p = from(plain).filter((l) => l !== 'ENV ENGINE_BROWSER=swiftshader' && !l.startsWith("# Software drawing, asserted") && !l.startsWith('RUN echo "viralfarm-worker built from worker/Dockerfile"'));
    expect(g).toEqual(p);
    expect(gpu).toContain('ENV ENGINE_BROWSER=gpu');
    expect(plain).toContain('ENV ENGINE_BROWSER=swiftshader');
    expect(fs.readFileSync(path.join(ROOT, 'worker', 'Dockerfile.gpu.dockerignore'), 'utf8').split('\n').slice(1)).toEqual(fs.readFileSync(path.join(ROOT, 'worker', 'Dockerfile.dockerignore'), 'utf8').split('\n').slice(1));
  });

  it('the renderer rule: the card is accepted; software, or a card not listed, is refused', () => {
    expect(gpuRendererProblem('ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)', ['NVIDIA'])).toBeNull();
    expect(gpuRendererProblem('ANGLE (NVIDIA, Vulkan 1.4.329 (NVIDIA NVIDIA GeForce RTX 2060 (0x00001F08)), NVIDIA)', ['nvidia'])).toBeNull();
    for (const sw of ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL ES 3.2)', 'lavapipe', 'Google SwiftShader']) {
      expect(gpuRendererProblem(sw, ['NVIDIA'])).toMatch(/software/);
      expect(gpuRendererProblem(sw, ['Mesa', 'Google', 'lavapipe'])).toMatch(/software/);    // whatever the setting says
    }
    expect(gpuRendererProblem('ANGLE (AMD, Radeon RX 7600, OpenGL ES 3.2)', ['NVIDIA'])).toMatch(/none of the accepted/);
    expect(gpuRendererProblem('', ['NVIDIA'])).toMatch(/no WebGL renderer/);
    expect(gpuRendererProblem(null, ['NVIDIA'])).toMatch(/no WebGL renderer/);
  });
});

// ---------------------------------------------------------------------------------------------------
// 2. With Docker and the card
// ---------------------------------------------------------------------------------------------------

const why = gpuSkipReason();

/** Run inside the container as the job's user: what it can reach and see. */
const INSIDE = String.raw`
const net = require('node:net'), dns = require('node:dns'), fs = require('node:fs');
const tryConnect = (o) => new Promise((r) => { const s = net.connect(o); const t = setTimeout(() => { s.destroy(); r('timeout'); }, 3000); s.on('connect', () => { clearTimeout(t); s.destroy(); r('CONNECTED'); }); s.on('error', (e) => { clearTimeout(t); r(e.code); }); });
(async () => {
  const out = {};
  out.internet = await tryConnect({ host: '1.1.1.1', port: 443 });
  out.gateway = await tryConnect({ host: '172.17.0.1', port: 2375 });
  out.dns = await new Promise((r) => dns.lookup('example.com', (e, a) => r(e ? e.code : a)));
  out.persistenced = await tryConnect({ path: '/run/nvidia-persistenced/socket' });
  out.interfaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((l) => l.trim().split(':')[0]).filter(Boolean);
  out.caps = fs.readFileSync('/proc/self/status', 'utf8').split('\n').filter((l) => /^Cap(Eff|Prm|Bnd)/.test(l)).map((l) => l.split(/\s+/)[1]);
  out.uid = process.getuid();
  out.seen = ['/var/run/docker.sock', '/run/docker.sock', '/tmp/.X11-unix', '/run/user/1000', '/dev/nvidia0', '/dev/dri/renderD128'].filter((p) => fs.existsSync(p));
  out.devices = fs.readdirSync('/dev').sort();
  try { fs.writeFileSync('/usr/lib/x86_64-linux-gnu/x', 'x'); out.rootWritable = true; } catch { out.rootWritable = false; }
  console.log(JSON.stringify(out));
})();`;

const RENDERER = String.raw`
const { openPage } = await import('/app/engine/tools/page.mjs');
const p = await openPage({ film: '/engine/films/sample/film.js', scale: 0.25 });
console.log(JSON.stringify({ renderer: p.renderer, mode: process.env.ENGINE_BROWSER }));
await p.close();`;

describe.skipIf(!!why)(`the job container with the graphics card (${GPU_IMAGE})${why ? ` - skipped: ${why}` : ''}`, () => {
  afterAll(() => { removeGpuContainers(); });

  it('lib/host: no network, no capability, no host socket, a read-only root; the browser draws on the card', async () => {
    const host = new DockerHost();
    const c = await host.start({ jobId: 'gpu-iso', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: 4096 } });
    try {
      const insp = JSON.parse(spawnSync('docker', ['inspect', c.name], { encoding: 'utf8' }).stdout)[0].HostConfig;
      expect(insp).toMatchObject({ NetworkMode: 'none', Privileged: false, ReadonlyRootfs: true, CapDrop: ['ALL'], IpcMode: 'private', CgroupnsMode: 'private' });
      expect(insp.CapAdd ?? []).toEqual([]);
      expect(insp.Binds ?? []).toEqual([]);
      expect(insp.Devices ?? []).toEqual([]);
      expect(insp.DeviceRequests).toHaveLength(1);
      const r = await c.run(['node', '-e', INSIDE], { timeoutMs: 60_000 });
      expect(r.exitCode, r.stderr).toBe(0);
      const o = JSON.parse(r.stdout.trim().split('\n').pop()!);
      expect(o.internet).not.toBe('CONNECTED');
      expect(o.gateway).not.toBe('CONNECTED');
      expect(o.dns).toMatch(/^E/);                           // a lookup fails: no name server, no network
      expect(o.persistenced).toBe('ENOENT');                 // the host daemon's socket is masked
      expect(o.interfaces).toEqual(['lo']);
      expect(o.caps).toEqual(['0000000000000000', '0000000000000000', '0000000000000000']);
      expect(o.uid).toBe(1001);
      expect(o.seen).toEqual(['/dev/nvidia0', '/dev/dri/renderD128']);
      expect(o.rootWritable).toBe(false);
      // the only host devices: the NVIDIA driver's and the card's own
      const base = new Set(['console', 'core', 'fd', 'full', 'mqueue', 'null', 'ptmx', 'pts', 'random', 'shm', 'stderr', 'stdin', 'stdout', 'tty', 'urandom', 'zero']);
      expect(o.devices.filter((d: string) => !base.has(d))).toEqual(['dri', 'nvidia-modeset', 'nvidia-uvm', 'nvidia-uvm-tools', 'nvidia0', 'nvidiactl']);
      const b = await c.run(['node', '--input-type=module', '-'], { stdin: RENDERER, timeoutMs: 120_000, cwd: '/app' });
      expect(b.exitCode, b.stderr).toBe(0);
      const g = JSON.parse(b.stdout.trim().split('\n').pop()!);
      expect(g.mode).toBe('gpu');
      expect(g.renderer).toMatch(/NVIDIA/);
      expect(gpuRendererProblem(g.renderer, ['NVIDIA'])).toBeNull();
    } finally { await c.destroy(); }
  }, 300_000);

  it('a card that is not there fails at start with gpu-unavailable, and no container is left', async () => {
    const e = await new DockerHost().start({ jobId: 'gpu-none', namePrefix: PREFIX, image: GPU_IMAGE, gpu: { devices: '7' } }).catch((x) => x);
    expect(e).toBeInstanceOf(HostError);
    expect((e as HostError).code).toBe('gpu-unavailable');
    expect(String(e.message)).toMatch(/not available on this machine/);
    expect(removeGpuContainers()).toEqual([]);
  }, 120_000);

  describe('lib/render in sandbox-gpu mode', () => {
    let t: LedgerTestDb;
    let ws: string;
    beforeAll(async () => {
      t = await createLedgerTestDb('rendergpu');
      ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-render-gpu-'));
      fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
      fs.copyFileSync(SAMPLE_FILM, path.join(ws, 'film', 'film.js'));
      fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), toneWav(6.6));
      fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(sampleWords()));
    });
    afterAll(async () => { await t?.drop(); if (ws) fs.rmSync(ws, { recursive: true, force: true }); removeGpuContainers(); });

    it('the sample film\'s draft, rendered in the job container on the graphics card: a video, the card\'s renderer on record', async () => {
      const { creatorId } = await newCreator(t.pool);
      await purchaseCredits(t.pool, { creatorId, microCredits: 100_000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
      const infos: RenderInfo[] = [];
      const env = { ...CREDITS_ENV, ...BASE_ENV, RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: GPU_IMAGE, JOB_CONTAINER_PREFIX: PREFIX, JOB_RENDER_CPUS: '4', JOB_RENDER_MEMORY_MB: '8192', RENDER_CONCURRENCY: '2' };
      const tool = new RenderTool({ db: t.pool, env, onRendered: (i) => infos.push(i) });
      const req: RenderRequest = { kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: SAMPLE_BEATS, signal: new AbortController().signal };
      const r = await tool.render(req);
      expect(r, JSON.stringify(r).slice(0, 2000)).toMatchObject({ ok: true, mp4Path: 'renders/draft.mp4' });
      expect(infos[0]).toMatchObject({ mode: 'sandbox-gpu', unsandboxed: false, outcome: 'video', frames: 105 });
      expect(infos[0].renderer).toMatch(/NVIDIA/);
      const rec = JSON.parse(fs.readFileSync(path.join(ws, 'renders', 'draft.json'), 'utf8'));
      expect(rec).toMatchObject({ mode: 'sandbox-gpu', unsandboxed: false, scale: 0.5, fps: 15 });
      expect(rec.renderer).toMatch(/NVIDIA/);
      if (r.ok) expect(r.reports.map((x) => x.check)).not.toContain('unsandboxed');
      console.log(`sandbox-gpu draft of the sample: running ${(infos[0].runningMs / 1000).toFixed(1)} s, ${infos[0].blocks} block(s), renderer ${infos[0].renderer}`);
      expect(removeGpuContainers()).toEqual([]);
    }, 900_000);
  });
});
