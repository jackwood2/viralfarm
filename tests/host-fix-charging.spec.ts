// Fix round "render charging" (docs/handover/fix-render-charging.md), the lib/host side of the faults found in
// docs/verification/web-and-fixes-2026-12-05.md section B2:
//
//   1. the card watchdog judges each card on its own (fault 1): a job on another card is never killed or blamed; the
//      listing of processes is split by the cards' headings; a container is watched on the card it was given;
//   2. another CONTAINER holding the most of a card (fault 2: a second worker process's job) is left to its own
//      watchdog: ours wait up to 3 s, and only then are destroyed (not at fault); a process outside any container
//      (the desktop) still gets ours killed at once, not at fault;
//   3. the host's memory under its reserve is attributed (fault 3): the watched container whose own control group holds
//      the most is destroyed, at fault, and no other; only when a container's memory cannot be read are all destroyed;
//   4. the verdict is sticky: once at fault, a later act that is not the job's does not clear it (mutant G17);
//   5. `all` with more than one card is refused (fault 1, mutant L2);
//   6. the card lock holds across processes on one machine and is freed when its holder dies (fault 2);
//   7. Modal's price of a container-second from its resources (REQ-TECH-80), with stated TEST rates, not Modal's.
// No graphics card, Docker or Modal is used: a stand-in nvidia-smi, /proc and control groups of the test's own.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, afterAll } from 'vitest';
import {
  GpuWatch, WATCH_RULES, WatchVerdict, parseCardProcessesByCard, gpuCard, HostError, lockCards, CardLockError,
  modalRates, modalPricePerSecond, costUsdMicros, picosPerSecond, PriceConfigError, type GpuWatchConfig, type GpuWatchOptions,
} from '../lib/host';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); roots.push(d); return d; };

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const CFG: GpuWatchConfig = { cardReserveMb: 1024, hostReserveMb: 1000, intervalMs: 20 };

/** A machine of the test's own: nvidia-smi (one line of free memory per card; the processes per card, under headings), docker, /proc, cgroups. */
function machine() {
  const root = tmp('vf-fixch-gpu-');
  const bin = path.join(root, 'bin'), proc = path.join(root, 'proc'), st = path.join(root, 'state'), cg = path.join(root, 'cgroup');
  for (const d of [bin, proc, st, cg]) fs.mkdirSync(d);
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
  const meminfo = (availMb: number) => fs.writeFileSync(path.join(proc, 'meminfo'), `MemTotal: 32000000 kB\nMemAvailable: ${availMb * 1024} kB\n`);
  meminfo(20000);
  /** Per card, its processes: [host pid, container id or null (a process outside any container), used MiB]. */
  const cards = (gpus: [number, string | null, number][][]) => {
    let out = '==============NVSMI LOG==============\n\nAttached GPUs : ' + gpus.length + '\n';
    gpus.forEach((ps, i) => {
      out += `GPU 00000000:0${i + 1}:00.0\n    Processes\n`;
      for (const [pid, id, used] of ps) {
        out += `        GPU instance ID                   : N/A\n        Process ID                        : ${pid}\n            Type                          : G\n            Name                          : chrome\n            Used GPU Memory               : ${used} MiB\n`;
        fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
        fs.writeFileSync(path.join(proc, String(pid), 'cgroup'), id ? `0::/system.slice/docker-${id}.scope\n` : '0::/user.slice/user-1000.slice/session-2.scope\n');
        fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tchrome\nNSpid:\t${pid}\t${pid % 1000}\n`);
      }
    });
    set('pids', out);
  };
  /** A container's own memory as its control group (cgroup v2, systemd driver) would say. */
  const memory = (id: string, mb: number) => {
    const d = path.join(cg, 'system.slice', `docker-${id}.scope`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'memory.current'), String(mb * 1048576));
  };
  const log = () => fs.readFileSync(path.join(st, 'docker.log'), 'utf8').split('\n').filter(Boolean);
  const watch = (o: GpuWatchOptions = {}) => new GpuWatch({ PATH: `${bin}:/usr/bin:/bin` }, { procRoot: proc, cgroupRoot: cg, stream: false, killShell: false, auto: false, ...o });
  return { set, cards, memory, meminfo, log, watch };
}
function watched(id: string, card?: number) {
  const w = { destroyed: 0, notes: [] as string[], atFault: [] as boolean[] };
  return { w, entry: { id, name: `vf-fixch-${id.slice(0, 4)}`, user: '1001:1001', cfg: CFG, ...(card === undefined ? {} : { card }), note: (t: string, f?: boolean) => { w.notes.push(t); w.atFault.push(f === true); }, destroy: async () => { w.destroyed += 1; } } };
}

describe('the processes on each card', () => {
  it('split by the cards\' headings, in index order; a listing without headings counts on every card', () => {
    const out = 'GPU 00000000:01:00.0\n    Processes\n        Process ID : 11\n            Used GPU Memory : 100 MiB\nGPU 00000000:02:00.0\n    Processes\n        Process ID : 22\n            Used GPU Memory : Not available\n        Process ID : 23\n            Used GPU Memory : 7 MiB\n';
    expect(parseCardProcessesByCard(out)).toEqual([{ pid: 11, usedMb: 100, card: 0 }, { pid: 22, usedMb: null, card: 1 }, { pid: 23, usedMb: 7, card: 1 }]);
    expect(parseCardProcessesByCard('    Processes\n        Process ID : 5\n            Used GPU Memory : 9 MiB\n')).toEqual([{ pid: 5, usedMb: 9, card: null }]);
  });
});

describe('the watchdog judges each card on its own (B2 fault 1)', () => {
  it('a film fills card 0; a job on card 1 holding more memory than the film is neither killed nor blamed; the film is, at fault', async () => {
    const m = machine();
    m.set('free', '30\n16000\n');
    m.cards([[[1001, A, 5000]], [[2002, B, 8000]]]);
    const g = m.watch();
    const film = watched(A, 0), other = watched(B, 1);
    g.add(film.entry); g.add(other.entry);
    await g.look();
    expect(m.log()).toEqual(['exec 1']);
    expect(film.w.atFault).toEqual([true]);
    expect(film.w.notes[0]).toMatch(/graphics card 0's free memory fell to 30 MiB.*held the most of the card \(5000 MiB\)/);
    expect(other.w.notes).toEqual([]);
  });

  it('both cards under the reserve: each card\'s own top holder is the one at fault on it', async () => {
    const m = machine();
    m.set('free', '30\n40\n');
    m.cards([[[1001, A, 5000], [3003, C, 200]], [[2002, B, 7000]]]);
    const g = m.watch();
    const a = watched(A, 0), b = watched(B, 1), c = watched(C, 0);
    g.add(a.entry); g.add(b.entry); g.add(c.entry);
    await g.look();
    expect(m.log().sort()).toEqual(['exec 1', 'exec 2']);
    expect([a.w.atFault, b.w.atFault, c.w.notes]).toEqual([[true], [true], []]);
  });
});

describe('another container holding the most of a card (B2 fault 2)', () => {
  it('ours are left to the other\'s own watchdog for 3 s, then destroyed, not at fault; nothing is killed meanwhile', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.cards([[[1001, A, 256], [2002, B, 5000]]]);           // B: a container this watchdog does not watch
    const g = m.watch();
    const ours = watched(A, 0);
    g.add(ours.entry);
    const t0 = Date.now();
    await g.look();
    expect(ours.w.notes).toEqual([]);
    while (ours.w.destroyed === 0 && Date.now() - t0 < 6000) { await sleep(100); await g.look(); }
    expect(Date.now() - t0).toBeGreaterThanOrEqual(WATCH_RULES.underMsBeforeDestroy);
    expect(ours.w.destroyed).toBe(1);
    expect(ours.w.atFault).toEqual([false]);
    expect(ours.w.notes[0]).toMatch(/held by another container, not this job/);
    expect(m.log()).toEqual([]);
  }, 20_000);

  it('the other worker frees its card in time: ours is never touched', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.cards([[[1001, A, 256], [2002, B, 5000]]]);
    const g = m.watch();
    const ours = watched(A, 0);
    g.add(ours.entry);
    await g.look();
    m.set('free', '3000\n');
    m.cards([[[1001, A, 256]]]);
    await sleep(WATCH_RULES.underMsBeforeDestroy + 200);
    await g.look();
    expect(ours.w.notes).toEqual([]);
    expect(ours.w.destroyed).toBe(0);
  }, 20_000);

  it('a process outside any container (the desktop) holding the most: ours on the card are killed at once, not at fault', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.cards([[[1001, A, 900], [4242, null, 4000]]]);
    const g = m.watch();
    const ours = watched(A, 0);
    g.add(ours.entry);
    await g.look();
    expect(m.log()).toEqual(['exec 1']);
    expect(ours.w.atFault).toEqual([false]);
    expect(ours.w.notes[0]).toMatch(/held by processes that are not this job's/);
  });
});

describe('the host\'s memory is attributed (B2 fault 3)', () => {
  it('under the reserve: the container whose own memory is the largest is destroyed, at fault; the other is untouched, also a moment later', async () => {
    const m = machine();
    m.memory(A, 2600); m.memory(B, 120);
    m.meminfo(800);
    m.set('free', '5000\n');
    const g = m.watch();
    const big = watched(A, 0), small = watched(B, 0);
    g.add(big.entry); g.add(small.entry);
    await g.look();
    expect(big.w.destroyed).toBe(1);
    expect(big.w.atFault).toEqual([true]);
    expect(big.w.notes[0]).toMatch(/JOB_GPU_HOST_RESERVE_MB.*held 2600 MiB of its own.*the most/);
    // the memory is not back yet: for a moment the host is not judged again (the destroyed container's memory is freed)
    await g.look();
    expect(small.w.notes).toEqual([]);
    expect(small.w.destroyed).toBe(0);
  });

  it('a container\'s own memory cannot be read: every container under the reserve is destroyed, not at fault (it fails closed)', async () => {
    const m = machine();
    m.memory(A, 2600);                                   // B's control group cannot be read
    m.meminfo(800);
    m.set('free', '5000\n');
    const g = m.watch();
    const a = watched(A, 0), b = watched(B, 0);
    g.add(a.entry); g.add(b.entry);
    await g.look();
    expect([a.w.destroyed, b.w.destroyed]).toEqual([1, 1]);
    expect([...a.w.atFault, ...b.w.atFault]).toEqual([false, false]);
    expect(a.w.notes[0]).toMatch(/could not be read/);
  });
});

describe('the verdict (mutant G17)', () => {
  it('once at fault, a later act that is not the job\'s does not clear it; never at fault: host-caused', () => {
    const v = new WatchVerdict();
    expect(v.hostCaused).toBe(false);
    v.note('killed: its processes held the most of the card', true);
    v.note('the host\'s memory fell under the reserve: destroyed', false);
    expect(v.atFault).toBe(true);
    expect(v.hostCaused).toBe(false);
    expect(v.notes).toHaveLength(2);
    const w = new WatchVerdict();
    w.note('the card could not be read: destroyed');
    expect(w.hostCaused).toBe(true);
  });
});

describe('which card a container gets (B2 fault 1, mutant L2)', () => {
  it('"all" is the only card on a machine with one; refused with several; an index it has, or gpu-unavailable', () => {
    expect(gpuCard(undefined, 1)).toBe(0);
    expect(gpuCard('all', 1)).toBe(0);
    expect(gpuCard('1', 2)).toBe(1);
    const e = (() => { try { gpuCard('all', 2); return null; } catch (x) { return x as HostError; } })();
    expect(e).toBeInstanceOf(HostError);
    expect(e!.code).toBe('bad-input');
    expect(e!.message).toMatch(/2 graphics cards/);
    expect(() => gpuCard('2', 2)).toThrow(/graphics card 2 is not available on this machine \(it has 2\)/);
  });
});

const ROOT = path.resolve(__dirname, '..');
/** A second worker process that takes card `device`'s lock in `dir`, says HELD, and holds it until killed. */
function holder(dir: string, device: string) {
  const script = path.join(tmp('vf-fixch-holder-'), 'hold.mts');
  fs.writeFileSync(script, `import { lockCards } from ${JSON.stringify(path.join(ROOT, 'lib', 'host', 'cardlock.ts'))};
await lockCards([${JSON.stringify(device)}], { maxWaitMs: 60_000, env: { RENDER_CARD_LOCK_DIR: ${JSON.stringify(dir)} } });
console.log('HELD');
setInterval(() => {}, 1000);
`);
  const p = spawn(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const held = new Promise<void>((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error(`the holder said nothing in 30 s: ${out}`)), 30_000);
    p.stdout.on('data', (b) => { out += b; if (out.includes('HELD')) { clearTimeout(t); resolve(); } });
    p.stderr.on('data', (b) => { out += b; });
  });
  return { p, held };
}

describe('the card lock across processes (B2 fault 2)', () => {
  it('a second process waits for the card while the first holds it; it gets it when the holder dies (SIGKILL), with nothing left to clear', async () => {
    const dir = tmp('vf-fixch-locks-');
    const env = { RENDER_CARD_LOCK_DIR: dir };
    const h = holder(dir, '0');
    try {
      await h.held;
      const t0 = Date.now();
      await expect(lockCards(['0'], { maxWaitMs: 700, env })).rejects.toMatchObject({ reason: 'timeout' });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(650);
      // another card is free
      const other = await lockCards(['1'], { maxWaitMs: 2000, env });
      other();
      const waiting = lockCards(['0'], { maxWaitMs: 20_000, env });
      await sleep(300);
      h.p.kill('SIGKILL');
      const rel = await waiting;
      expect(Date.now() - t0).toBeLessThan(15_000);
      // held by this process now: a second taker here waits too, and gets it once released
      const ac = new AbortController();
      const second = lockCards(['0'], { maxWaitMs: 20_000, signal: ac.signal, env });
      await sleep(300);
      rel(); rel();
      (await second)();
      // an abort while waiting ends the wait
      const r3 = await lockCards(['0'], { maxWaitMs: 5000, env });
      const ac2 = new AbortController();
      const w = lockCards(['0'], { maxWaitMs: 20_000, signal: ac2.signal, env });
      ac2.abort();
      await expect(w).rejects.toBeInstanceOf(CardLockError);
      r3();
    } finally { try { h.p.kill('SIGKILL'); } catch { /* gone */ } }
  }, 60_000);

  it('several cards are taken in index order and all given back on release; a bad name is refused', async () => {
    const dir = tmp('vf-fixch-locks-');
    const env = { RENDER_CARD_LOCK_DIR: dir };
    const all = await lockCards(['1', '0'], { maxWaitMs: 2000, env });
    await expect(lockCards(['1'], { maxWaitMs: 300, env })).rejects.toMatchObject({ reason: 'timeout' });
    all();
    (await lockCards(['0', '1'], { maxWaitMs: 2000, env }))();
    await expect(lockCards(['*'], { maxWaitMs: 300, env })).rejects.toMatchObject({ reason: 'unavailable' });
  }, 30_000);
});

/** TEST VALUES, deliberately not Modal's: a core-second $0.00001, a GiB-second $0.000002, a T4-second $0.0001, 3x. */
const RATES = { MODAL_CPU_USD_PER_CORE_SECOND: '0.00001', MODAL_MEMORY_USD_PER_GIB_SECOND: '0.000002', MODAL_GPU_USD_PER_SECOND: 'T4:0.0001,L4:0.0002', MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: '3' };

describe('the price of a container-second on Modal (REQ-TECH-80), from its resources and the rates set', () => {
  it('with a card: list CPU and memory plus the card; without: CPU and memory times the multiplier; rounded up once, exactly', () => {
    const r = modalRates(RATES);
    // 8 cores x 10 + 16 GiB x 2 + 100 = 212 micro-dollars a second (list rates with a card)
    const gpu = modalPricePerSecond({ cpus: 8, memoryMb: 16384, gpu: 'T4' }, r);
    expect(picosPerSecond(gpu)).toBe(212_000_000n);
    expect(costUsdMicros(gpu, 30)).toBe(6360);
    // 1 core x 10 + 2 GiB x 2 = 14, x 3 = 42 micro-dollars a second (a Sandbox without a card)
    const cpu = modalPricePerSecond({ cpus: 1, memoryMb: 2048, gpu: null }, r);
    expect(costUsdMicros(cpu, 10)).toBe(420);
    // a quarter core and 1000 MiB: 2.5 + 1.953125 = 4.453125, x 3 = 13.359375 a second: 10 s is 133.59375, rounded up
    expect(costUsdMicros(modalPricePerSecond({ cpus: 0.25, memoryMb: 1000, gpu: null }, r), 10)).toBe(134);
    // two cards
    expect(picosPerSecond(modalPricePerSecond({ cpus: 1, memoryMb: 1024, gpu: 'L4:2' }, r))).toBe(412_000_000n);
  });

  it('every rate is required and named when missing or malformed; a card without a rate is refused', () => {
    for (const k of Object.keys(RATES)) {
      const env: Record<string, string | undefined> = { ...RATES, [k]: undefined };
      expect(() => modalRates(env)).toThrow(new RegExp(k));
    }
    expect(() => modalRates({ ...RATES, MODAL_CPU_USD_PER_CORE_SECOND: '1e-5' })).toThrow(PriceConfigError);
    expect(() => modalRates({ ...RATES, MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: '0.5' })).toThrow(/at least 1/);
    expect(() => modalPricePerSecond({ cpus: 1, memoryMb: 1024, gpu: 'A100' }, modalRates(RATES))).toThrow(/no rate for the card A100/);
  });
});
