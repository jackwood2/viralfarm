// Verifier pass over RENDER_MODE=sandbox-gpu (docs/verification/sandbox-gpu-2026-12-04.md): the card's memory and the
// container's memory limit.
//
// A film is plain JavaScript in the page; it needs no exploit to allocate WebGL textures. On this machine (NVIDIA
// driver 595.84, ANGLE on GL/EGL) the driver keeps textures past the card's own memory in the HOST's memory, allocated
// by the kernel driver: that memory is not charged to the container's memory cgroup, so `--memory` does not bound it.
//
//   FAULT (high): a page in a job container started by lib/host with the card and a 1 GB memory limit takes several
//                 GB of the host's memory. Fails now; passes once the container's use of host memory through the
//                 card is bounded (or the mode refuses to run without such a bound).
//   (Not a test here: the card's own memory has no per-container bound either; measured by hand, another container
//   filling it did not stop or change a render: its output was byte-identical. See the report.)
//   First run (2026-12-05): asked 8628 MiB, got 8640 MiB, container cgroup peak 262 MiB of 1024, host MemAvailable
//   fell by 6170 MiB. Another agent may use the machine's memory at the same time: the margin is large on purpose.
//
// Skipped without Docker, NVIDIA's runtime, a card, or the image viralfarm-worker:gpu-test (WORKER_GPU_TEST_IMAGE).
// It moves at most (free card memory + 3 GB) of textures and releases them; it needs about 4 GB of free host memory.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, afterAll } from 'vitest';
import { DockerHost } from '../lib/host';

const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const PREFIX = 'vf-verify5-mem-';

function skipReason(): string | null {
  const v = spawnSync('docker', ['info', '--format', '{{json .Runtimes}}'], { encoding: 'utf8', timeout: 30_000 });
  if (v.status !== 0) return 'no Docker daemon answers';
  if (!/"nvidia"/.test(v.stdout)) return 'Docker has no NVIDIA container runtime';
  const n = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 20_000 });
  if (n.status !== 0) return 'no NVIDIA card (nvidia-smi)';
  if (spawnSync('docker', ['image', 'inspect', GPU_IMAGE], { timeout: 30_000 }).status !== 0) return `the image ${GPU_IMAGE} is not built`;
  if (availableMb() < 6000) return 'less than 6 GB of host memory available';
  return null;
}
function availableMb(): number {
  const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
  return m ? Math.round(Number(m[1]) / 1024) : 0;
}
function cardFreeMb(): number {
  const n = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 20_000 });
  return Number(n.stdout.trim().split('\n')[0]) || 0;
}
function removeMine() {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 30_000 });
  const names = r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
  if (names.length) spawnSync('docker', ['rm', '-f', '-v', ...names], { timeout: 120_000 });
}

/** In the container, as the job's user: the engine's own gpu browser, one page allocating `mb` MiB of 16 MiB textures. */
const TEXTURES = String.raw`
import { createRequire } from 'node:module';
const { chromium } = createRequire('/app/package.json')('playwright-core');
const { launchOptions } = await import('/app/engine/tools/page.mjs');
const mb = Number(process.argv[2]), hold = Number(process.argv[3]);
const o = launchOptions('gpu');
const b = await chromium.launch({ ...o, env: { ...process.env, HOME: '/tmp' } });
const p = await b.newPage();
// the renderer first, in its own call (day-2 pass: the allocation's page is now expected to lose its GPU process)
console.log('READY ' + await p.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const e = gl.getExtension('WEBGL_debug_renderer_info'); return gl.getParameter(e.UNMASKED_RENDERER_WEBGL); }));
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
  return { ren, got, err };
}, mb).catch((e) => ({ crashed: String(e && e.message || e).slice(0, 160) }));
console.log(JSON.stringify(r));
await new Promise((res) => setTimeout(res, hold * 1000));
await b.close().catch(() => {});`;

const why = skipReason();

describe.skipIf(!!why)(`sandbox-gpu: the card's memory against the container's memory limit${why ? ` - skipped: ${why}` : ''}`, () => {
  afterAll(() => removeMine());

  // Day-2 pass (docs/verification/day2-2026-12-05.md, fork B): was "FAULT (high): a film's textures past the card's
  // memory take the HOST's memory, outside the container's 1 GB limit". e7d9d94's watchdog (lib/host/gpuwatch.ts) kills
  // the page's GPU process before the card fills; the page then crashes or loses its context, which the test as first
  // written did not allow (it read the renderer from the allocation's own result). Rewritten: the renderer is read first,
  // a crash of the allocating page is caught, and the claim (host memory bounded) is kept. At this upload rate (about
  // 0.5 GB/s) it holds; a burst allocation does not: tests/host-verify6-gpu-watch.spec.ts.
  it('a film\'s textures uploaded past the card\'s memory: the host loses no more than the container\'s 1 GB limit plus 1 GB (the watchdog kills the page\'s GPU process)', async () => {
    const LIMIT_MB = 1024;
    const c = await new DockerHost().start({ jobId: 'mem', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: LIMIT_MB } });
    try {
      const ask = cardFreeMb() + 3072;
      const before = availableMb();
      let lowest = before, cgroupPeak = 0;
      const timer = setInterval(() => {
        lowest = Math.min(lowest, availableMb());
        const cg = spawnSync('docker', ['exec', c.name, 'cat', '/sys/fs/cgroup/memory.current'], { encoding: 'utf8', timeout: 5000 });
        cgroupPeak = Math.max(cgroupPeak, Math.round(Number(cg.stdout.trim() || 0) / 1048576));
      }, 1000);
      let r;
      try {
        r = await c.run(['node', '--input-type=module', '-', String(ask), '12'], { stdin: TEXTURES, cwd: '/app', timeoutMs: 240_000 });
      } finally { clearInterval(timer); }
      const lines = r.stdout.trim().split('\n');
      const ready = lines.find((l) => l.startsWith('READY ')) ?? '';
      const out = { ...JSON.parse(lines.filter((l) => l.startsWith('{')).pop() || '{}'), ren: ready.slice(6) };
      const tookFromHost = before - lowest;
      console.log(`asked ${ask} MiB of textures (card free + 3 GB); the page: ${JSON.stringify(out)}; container cgroup peak ${cgroupPeak} MiB of a ${LIMIT_MB} MiB limit; host MemAvailable fell by ${tookFromHost} MiB; notes ${JSON.stringify(c.notes)}`);
      expect(out.ren).toMatch(/NVIDIA/);
      // the container's own accounting stayed under its limit (that is the point: the limit did not see it) ...
      expect(cgroupPeak).toBeLessThan(LIMIT_MB);
      // ... and the claim under test: a job cannot take more of the host's memory than its limit (with 1 GB of slack)
      expect(tookFromHost, `host memory taken by a container limited to ${LIMIT_MB} MiB`).toBeLessThanOrEqual(LIMIT_MB + 1024);
    } finally { await c.destroy(); }
  }, 400_000);
});
