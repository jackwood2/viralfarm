// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B2): attacks on the graphics card
// watchdog as e07c0b8 left it (lib/host/gpuwatch.ts: fails closed; the job holding the most card memory is "at fault"
// and only it is killed; anything else is "not at fault", and lib/render then gives back what the render paid).
//
//   1. Without a card (a stand-in nvidia-smi, docker and /proc, as tests/host-fix-day2-gpu-watch.spec.ts does):
//      FAULT (medium) (fails now): a machine with several cards. The cards' free memory is reduced to its minimum and
//                 NVML's list is read for every card at once, so when a film fills a small card the job holding the
//                 most memory on ANY card is "at fault": an innocent job on a larger card is killed and blamed (its
//                 customer pays), and the film is left to fill its card (and spill to the host) until the innocent
//                 job has been destroyed.
//      FAULT (low) (fails now): two worker processes on one machine (nothing stops a second: tools/worker has no lock;
//                 lib/render's slots and the watchdog are per process). Each watchdog sees only its own containers:
//                 process 1's innocent job is killed, "not at fault" (its render returned: ViralFarm pays), for what
//                 process 2's film did. Day 2's fault 2 again, between processes.
//   2. With the card (Docker, NVIDIA's runtime, viralfarm-worker:gpu-test):
//      FAULT (low) (fails now): on a host near JOB_GPU_HOST_RESERVE_MB, a container that uses memory WITHIN its own limit
//                 makes the watchdog destroy every container with a card, each "not at fault" (lib/render returns each
//                 render's cost): the film that did it renders for free, and other customers' renders are killed. The
//                 host's memory is attributable: each container's cgroup counts its own. Simulated by setting the
//                 reserve 1.2 GB under what this host has free (the host keeps more than 20 GB free throughout).
//
// "FAULT (severity) ..." fails now; "RISK ..." passes; a plain title is an attack that held. Containers: vf-v7b2-.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, afterAll } from 'vitest';
import { DockerHost, GpuWatch, type GpuWatchConfig, type GpuWatchOptions, type JobContainer } from '../lib/host';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const PREFIX = 'vf-v7b2-';
const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 });
const mine = () => sh('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}']).stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  const n = mine(); if (n.length) sh('docker', ['rm', '-f', '-v', ...n]);
});
const availableMb = () => Math.round(Number(/MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))![1]) / 1024);

const A = 'a'.repeat(64), B = 'b'.repeat(64);
const CFG: GpuWatchConfig = { cardReserveMb: 1024, hostReserveMb: 1000, intervalMs: 20 };

/** A machine of the test's own (as tests/host-fix-day2-gpu-watch.spec.ts): `free` is one line per card. */
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v7b2-gpu-'));
  roots.push(root);
  const bin = path.join(root, 'bin'), proc = path.join(root, 'proc'), st = path.join(root, 'state');
  for (const d of [bin, proc, st]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'nvidia-smi'), `#!/bin/sh
S=${st}
case "$*" in
  *memory.free*) cat $S/free; exit 0 ;;
  *PIDS*) cat $S/pids; exit 0 ;;
esac
exit 1
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
S=${st}
if [ "$1" = exec ]; then shift 4; shift 2; echo "exec $*" >> $S/docker.log; exit 0; fi
exit 1
`, { mode: 0o755 });
  const set = (name: string, v: string) => fs.writeFileSync(path.join(st, name), v);
  set('docker.log', '');
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 32000000 kB\nMemAvailable: 20000000 kB\n');
  /** Processes: [host pid, container id, used MiB]; NVML's -q output lists each card's processes under its own GPU heading. */
  const card = (gpus: [number, string, number][][]) => {
    let out = '';
    gpus.forEach((ps, i) => {
      out += `GPU 00000000:0${i + 1}:00.0\n    Processes\n`;
      for (const [pid, id, used] of ps) {
        out += `        Process ID                        : ${pid}\n            Type                          : G\n            Name                          : chrome\n            Used GPU Memory               : ${used} MiB\n`;
        fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
        fs.writeFileSync(path.join(proc, String(pid), 'cgroup'), `0::/system.slice/docker-${id}.scope\n`);
        fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tchrome\nNSpid:\t${pid}\t${pid % 1000}\n`);
      }
    });
    set('pids', out);
  };
  const log = () => fs.readFileSync(path.join(st, 'docker.log'), 'utf8').split('\n').filter(Boolean);
  const watch = (o: GpuWatchOptions = {}) => new GpuWatch({ PATH: `${bin}:/usr/bin:/bin` }, { procRoot: proc, stream: false, killShell: false, auto: false, ...o });
  return { set, card, log, watch };
}
function watched(id: string) {
  const w = { destroyed: 0, notes: [] as string[], atFault: [] as boolean[] };
  return { w, entry: { id, name: `${PREFIX}${id.slice(0, 4)}`, user: '1001:1001', cfg: CFG, note: (t: string, f?: boolean) => { w.notes.push(t); w.atFault.push(f === true); }, destroy: async () => { w.destroyed += 1; } } };
}

describe('the watchdog\'s verdict, with a stand-in machine', () => {
  it('FAULT (medium): two cards; a film fills the small card 0 (5000 MiB); an innocent job holds 8000 MiB of the large card 1, which has 16 GB free: the innocent job is killed and blamed, the film is not touched', async () => {
    const m = machine();
    m.set('free', '30\n16000\n');                        // card 0 full, card 1 with plenty free
    m.card([[[1001, A, 5000]], [[2002, B, 8000]]]);       // A: the film on card 0; B: an innocent render on card 1
    const g = m.watch();
    const film = watched(A), innocent = watched(B);
    g.add(film.entry); g.add(innocent.entry);
    await g.look();
    console.log(`[host-verify7] several cards: kills ${JSON.stringify(m.log())}; innocent notes ${JSON.stringify(innocent.w.notes)} at fault ${JSON.stringify(innocent.w.atFault)}`);
    // the claim (gpuwatch.ts): the job at fault is the one filling the card; another watched job is left alone
    expect(innocent.w.notes, 'the innocent job on the other card was killed').toEqual([]);
    expect(film.w.atFault).toEqual([true]);
  });

  it('FAULT (low): two worker processes, one card: process 1\'s innocent job (256 MiB) is killed "not at fault" for process 2\'s film (5000 MiB)', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[[1001, A, 256], [2002, B, 5000]]]);
    const p1 = m.watch(), p2 = m.watch();              // two processes: each watchdog holds only its own containers
    const innocent = watched(A), film = watched(B);
    p1.add(innocent.entry); p2.add(film.entry);
    await Promise.all([p1.look(), p2.look()]);
    console.log(`[host-verify7] two processes: kills ${JSON.stringify(m.log())}; innocent ${JSON.stringify(innocent.w.notes)} at fault ${JSON.stringify(innocent.w.atFault)}; film at fault ${JSON.stringify(film.w.atFault)}`);
    expect(film.w.atFault).toEqual([true]);
    // the claim (lib/render/slots.ts, the day-2 fix): a job is ended for what IT does to the card
    expect(innocent.w.notes, 'the innocent job of the other process was killed').toEqual([]);
  });
});

function gpuSkip(): string | null {
  if (sh('docker', ['version']).status !== 0) return 'no Docker daemon answers';
  if (!/"nvidia"/.test(sh('docker', ['info', '--format', '{{json .Runtimes}}']).stdout)) return 'Docker has no NVIDIA container runtime';
  if (sh('nvidia-smi', ['-L']).status !== 0) return 'no NVIDIA card';
  if (sh('docker', ['image', 'inspect', GPU_IMAGE]).status !== 0) return `the image ${GPU_IMAGE} is not built`;
  if (availableMb() < 14_000) return 'less than 14 GB of host memory available';
  return null;
}
/** In the container, as the job's user: the engine's gpu browser, one page holding `mb` MiB of textures (16 MiB each). */
const PAGE = String.raw`
import { createRequire } from 'node:module';
const { chromium } = createRequire('/app/package.json')('playwright-core');
const { launchOptions } = await import('/app/engine/tools/page.mjs');
const mb = Number(process.argv[2]);
const b = await chromium.launch({ ...launchOptions('gpu'), env: { ...process.env, HOME: '/tmp' } });
const p = await b.newPage();
const r = await p.evaluate(async (mb) => {
  const gl = document.createElement('canvas').getContext('webgl2'); const ts = []; let got = 0;
  while (got < mb) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 2048, 2048); const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); gl.clear(gl.COLOR_BUFFER_BIT); ts.push(t); got += 16; }
  gl.finish(); window.keep = ts;
  await new Promise((res) => setTimeout(res, 5000));
  return { got, lost: gl.isContextLost() };
}, mb).catch((e) => ({ crashed: String(e && e.message || e).slice(0, 160) }));
console.log('RESULT ' + JSON.stringify(r));
await b.close().catch(() => {});`;
const cardFreeMb = () => Number(sh('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits']).stdout.trim().split('\n')[0]) || 0;

const gpuWhy = gpuSkip();
describe.skipIf(!!gpuWhy)(`the watchdog with the card${gpuWhy ? ` - skipped: ${gpuWhy}` : ''}`, () => {
  it('a film that fills the card (without spilling) is the one at fault: its processes are killed and the container is NOT marked host-caused (its render is paid)', async () => {
    const c = await new DockerHost().start({ jobId: 'v7-filler', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 2, memoryMb: 2048 } });
    try {
      const ask = cardFreeMb() - 500;          // under the 1024 MiB reserve, short of the card's end: no spill to the host
      const out = await c.run(['node', '--input-type=module', '-', String(ask)], { stdin: PAGE, cwd: '/app', timeoutMs: 120_000 }).then((r) => r.stdout.toString(), (e: Error) => `ERROR ${e.message}`);
      const cc = c as JobContainer & { hostCaused?: boolean };
      console.log(`[host-verify7] filler asked ${ask} MiB: ${out.split('\n').filter((l) => /RESULT|ERROR/.test(l)).join(' | ')}; notes ${JSON.stringify(c.notes)}; hostCaused ${cc.hostCaused}`);
      expect((c.notes ?? []).join(' ')).toMatch(/its processes held the most of the card/);
      expect(cc.hostCaused).toBe(false);
    } finally { await c.destroy(); }
  }, 180_000);

  it('FAULT (low): on a host near its reserve, a container using memory within its own limit gets every card container destroyed "not at fault": itself (its render returned) and an innocent one', async () => {
    const was = process.env.JOB_GPU_HOST_RESERVE_MB;
    const reserve = availableMb() - 1200;
    process.env.JOB_GPU_HOST_RESERVE_MB = String(reserve);
    const host = new DockerHost();
    let innocent: JobContainer | null = null, hostile: JobContainer | null = null;
    try {
      innocent = await host.start({ jobId: 'v7-innocent', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 1, memoryMb: 1024 } });
      hostile = await host.start({ jobId: 'v7-hostile', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', gpu: {}, limits: { cpus: 1, memoryMb: 4096 } });
      // the film's container: 2.5 GB of its own memory, inside its 4 GB limit (a film's page could do the same)
      const r = await hostile.run(['node', '-e', 'const k=[];for(let i=0;i<5;i++)k.push(Buffer.alloc(500*1048576,1));setTimeout(()=>{},15000)'], { timeoutMs: 30_000 }).catch((e: Error) => ({ error: e.message }));
      await sleep(500);
      const h = hostile as JobContainer & { hostCaused?: boolean }, i = innocent as JobContainer & { hostCaused?: boolean };
      console.log(`[host-verify7] host reserve ${reserve} MiB: hostile ${JSON.stringify((r as { exitCode?: number }).exitCode ?? r)} notes ${JSON.stringify(h.notes)} hostCaused ${h.hostCaused}; innocent notes ${JSON.stringify(i.notes)} hostCaused ${i.hostCaused}; host available now ${availableMb()} MiB`);
      expect(h.notes?.join(' ')).toMatch(/JOB_GPU_HOST_RESERVE_MB/);   // the watchdog acted
      // the claim: a render is returned only when the host stopped it through no fault provable against the film
      expect(h.hostCaused, 'the container that used the memory was judged not at fault (its render would be returned)').toBe(false);
      expect(i.notes ?? [], 'an innocent container with the card was destroyed for another one\'s memory').toEqual([]);
    } finally {
      if (was === undefined) delete process.env.JOB_GPU_HOST_RESERVE_MB; else process.env.JOB_GPU_HOST_RESERVE_MB = was;
      await Promise.all([innocent?.destroy(), hostile?.destroy()]);
    }
  }, 180_000);
});
