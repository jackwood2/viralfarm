// The graphics card watchdog's rules (lib/host/gpuwatch.ts), fix of docs/verification/day2-2026-12-05.md section 2.2
// (faults 2 and 3) and the mutation survivors of its section 6 (G3, G4, G5): without a card, with a stand-in
// nvidia-smi, a stand-in docker and a /proc of the test's own, so every rule is held exactly.
//
//   - it fails closed: the processes on the card cannot be listed, or none of ours is found on a card under the reserve
//     for 3 s: destroyed, not the job's fault;
//   - the job at fault is the one whose processes hold the most card memory; only its processes are killed; another
//     watched job on the card is left alone; when the most is held by a process that is not ours (or cannot be read),
//     ours are killed and it is not their fault;
//   - its fixed rules: 3 kills or 3 s under the reserve destroys, 1 s between kills, a failed kill destroys;
//   - its defaults; the stream of readings and the kill shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { GpuWatch, gpuWatchConfig, parseCardProcesses, WATCH_RULES, type GpuWatchConfig, type GpuWatchOptions } from '../lib/host';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const CFG: GpuWatchConfig = { cardReserveMb: 1024, hostReserveMb: 1000, intervalMs: 20 };

/**
 * A machine of the test's own. `bin` holds nvidia-smi and docker:
 *   nvidia-smi --query-gpu=memory.free: `free` (one-shot); with -lms: "0, <free>" every 20 ms; -q -d PIDS: `pids`, or
 *   exit 15 when `pids-fail` exists.
 *   docker exec -i ... sh -c ...: a kill shell (each line read is logged `shell <pids>`, answered `k <killcode>`);
 *   docker exec -u ... kill -9 <pids>: logged `exec <pids>`, exits <killcode>.
 * `proc` holds <pid>/cgroup, <pid>/status and meminfo.
 */
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-fixd2-gpu-'));
  roots.push(root);
  const bin = path.join(root, 'bin'), proc = path.join(root, 'proc'), st = path.join(root, 'state');
  for (const d of [bin, proc, st]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'nvidia-smi'), `#!/bin/sh
S=${st}
case "$*" in
  *-lms*) while :; do echo "0, $(cat $S/free)"; sleep 0.02; done ;;
  *memory.free*) cat $S/free; exit 0 ;;
  *PIDS*) if [ -f $S/pids-fail ]; then echo "Unable to determine the device handle" >&2; exit 15; fi; cat $S/pids; exit 0 ;;
esac
exit 1
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
S=${st}
if [ "$1" = exec ] && [ "$2" = -i ]; then
  while read -r l; do echo "shell $l" >> $S/docker.log; echo "k $(cat $S/killcode)"; done
  exit 0
fi
if [ "$1" = exec ]; then shift 4; shift 2; echo "exec $*" >> $S/docker.log; exit $(cat $S/killcode); fi
exit 1
`, { mode: 0o755 });
  const set = (name: string, v: string) => fs.writeFileSync(path.join(st, name), v);
  set('free', '5000\n'); set('pids', '    Processes                             : None\n'); set('killcode', '0'); set('docker.log', '');
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 32000000 kB\nMemAvailable: 20000000 kB\n');
  /** Processes on the card: [host pid, container id or null (another form of control group), used MiB or null]. */
  const card = (ps: [number, string | null, number | null][]) => {
    let out = '    Processes\n';
    for (const [pid, id, used] of ps) {
      out += `        Process ID                        : ${pid}\n            Type                          : G\n            Name                          : chrome\n`;
      out += used === null ? '            Used GPU Memory               : Not available in WDDM driver model\n' : `            Used GPU Memory               : ${used} MiB\n`;
      fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
      fs.writeFileSync(path.join(proc, String(pid), 'cgroup'), id ? `0::/system.slice/docker-${id}.scope\n` : `0::/kubepods/besteffort/pod1/cri-containerd-${'d'.repeat(64)}\n`);
      fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tchrome\nNSpid:\t${pid}\t${pid % 1000}\n`);
    }
    set('pids', out);
  };
  const log = () => fs.readFileSync(path.join(st, 'docker.log'), 'utf8').split('\n').filter(Boolean);
  const watch = (o: GpuWatchOptions = {}) => new GpuWatch({ PATH: `${bin}:/usr/bin:/bin` }, { procRoot: proc, stream: false, killShell: false, auto: false, ...o });
  return { set, card, log, watch, proc, failPids: () => set('pids-fail', '1') };
}

function watched(id: string, cfg: GpuWatchConfig = CFG) {
  const w = { destroyed: 0, notes: [] as string[], atFault: [] as boolean[] };
  return { w, entry: { id, name: `vf-fixd2-${id.slice(0, 4)}`, user: '1001:1001', cfg, note: (t: string, f?: boolean) => { w.notes.push(t); w.atFault.push(f === true); }, destroy: async () => { w.destroyed += 1; } } };
}

describe('NVML\'s list of processes on the card', () => {
  it('each process with its card memory; "Not available" read as unknown', () => {
    const out = `Processes\n  Process ID : 12\n    Type : G\n    Used GPU Memory : 139 MiB\n  Process ID : 13\n    Used GPU Memory : Not available\n`;
    expect(parseCardProcesses(out)).toEqual([{ pid: 12, usedMb: 139 }, { pid: 13, usedMb: null }]);
    expect(parseCardProcesses('    Processes : None\n')).toEqual([]);
  });
});

describe('it fails closed (fault 3 of section 2.2)', () => {
  it('the card under the reserve and its processes cannot be listed: destroyed at once, not the job\'s fault', async () => {
    const m = machine();
    m.set('free', '40\n');
    m.failPids();
    const g = m.watch();
    const { w, entry } = watched(A);
    g.add(entry);
    await g.look();
    expect(w.destroyed).toBe(1);
    expect(w.notes.join(' ')).toMatch(/could not be listed/);
    expect(w.atFault).toEqual([false]);
    expect(g.size).toBe(0);
  });

  it('the card under the reserve and no process of ours recognised on it (another form of control group): destroyed after 3 s, not before, not the job\'s fault', async () => {
    const m = machine();
    m.set('free', '40\n');
    m.card([[4242, null, 5000]]);
    const g = m.watch();
    const { w, entry } = watched(A);
    g.add(entry);
    const t0 = Date.now();
    while (w.destroyed === 0 && Date.now() - t0 < 6000) { await g.look(); await sleep(100); }
    const took = Date.now() - t0;
    expect(w.destroyed).toBe(1);
    expect(took).toBeGreaterThanOrEqual(WATCH_RULES.underMsBeforeDestroy);
    expect(took).toBeLessThan(WATCH_RULES.underMsBeforeDestroy + 1000);
    expect(w.notes.join(' ')).toMatch(/no process of this container could be found/);
    expect(w.atFault).toEqual([false]);
    expect(m.log()).toEqual([]);   // nothing to kill
  }, 20_000);

  it('the card\'s memory unreadable: destroyed, not the job\'s fault', async () => {
    const m = machine();
    m.set('free', 'garbage\n');
    const g = m.watch();
    const { w, entry } = watched(A);
    g.add(entry);
    await g.look();
    expect(w.destroyed).toBe(1);
    expect(w.atFault).toEqual([false]);
  });

  it('the host\'s memory under its reserve: destroyed, not the job\'s fault', async () => {
    const m = machine();
    fs.writeFileSync(path.join(m.proc, 'meminfo'), 'MemAvailable: 500000 kB\n');
    const g = m.watch();
    const { w, entry } = watched(A);
    g.add(entry);
    await g.look();
    expect(w.destroyed).toBe(1);
    expect(w.notes.join(' ')).toMatch(/JOB_GPU_HOST_RESERVE_MB/);
    expect(w.atFault).toEqual([false]);
  });
});

describe('who is at fault (fault 2 of section 2.2: two jobs on one card)', () => {
  it('the job holding the most card memory is the only one killed, and it is at fault; the other is left alone', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 5200], [2002, B, 256], [3003, null, 139]]);
    const g = m.watch();
    const a = watched(A), b = watched(B);
    g.add(a.entry); g.add(b.entry);
    await g.look();
    expect(m.log()).toEqual(['exec 1']);   // A's process, by its pid inside the container (1001 % 1000)
    expect(a.w.atFault).toEqual([true]);
    expect(a.w.notes[0]).toMatch(/held the most of the card \(5200 MiB\).*killed \(1\)/);
    expect(b.w.notes).toEqual([]);
    expect(b.w.destroyed).toBe(0);
  });

  it('the job killed is no longer listed while its memory is still being freed: for a second after, the other job is not judged (measured on the card: it was killed as "the most")', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 5000], [2002, B, 529]]);
    const g = m.watch();
    const a = watched(A), b = watched(B);
    g.add(a.entry); g.add(b.entry);
    await g.look();
    expect(m.log()).toEqual(['exec 1']);
    m.card([[2002, B, 529]]);          // A's process gone from NVML's list; the card not yet freed
    const t0 = Date.now();
    while (Date.now() - t0 < WATCH_RULES.msBetweenKills - 150) { await g.look(); await sleep(20); }
    expect(m.log()).toEqual(['exec 1']);
    expect(b.w.notes).toEqual([]);
  }, 20_000);

  // Changed in the render-charging fix round (B2 fault 2 of docs/verification/web-and-fixes-2026-12-05.md): when the
  // top holder is another CONTAINER (another worker process's job), ours now wait for its own watchdog (tested in
  // tests/host-fix-charging.spec.ts). A process outside any container (here: another form of control group, so not
  // recognised as a container) still gets ours killed at once, as this test always said.
  it('a process that is not ours holds the most: every watched job on the card is killed, none at fault', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 900], [2002, B, 256], [3003, null, 4000]]);
    const g = m.watch();
    const a = watched(A), b = watched(B);
    g.add(a.entry); g.add(b.entry);
    await g.look();
    expect(m.log().sort()).toEqual(['exec 1', 'exec 2']);
    expect(a.w.atFault).toEqual([false]);
    expect(b.w.atFault).toEqual([false]);
    expect(a.w.notes[0]).toMatch(/held by processes that are not this job's/);
  });

  it('the card memory of a process cannot be read: every watched job on the card is killed, none at fault', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 5200], [2002, B, null]]);
    const g = m.watch();
    const a = watched(A), b = watched(B);
    g.add(a.entry); g.add(b.entry);
    await g.look();
    expect(m.log().sort()).toEqual(['exec 1', 'exec 2']);
    expect([...a.w.atFault, ...b.w.atFault]).toEqual([false, false]);
  });

  it('above the reserve nothing is done, whoever holds the card', async () => {
    const m = machine();
    m.set('free', '1500\n');
    m.card([[1001, A, 4000]]);
    const g = m.watch();
    const a = watched(A);
    g.add(a.entry);
    await g.look();
    expect(m.log()).toEqual([]);
    expect(a.w.notes).toEqual([]);
  });
});

describe('the fixed rules (mutants G3, G4, G5)', () => {
  it('G4, G3: kills at least 1 s apart; after the third, the next look under the reserve destroys', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 5000]]);
    const g = m.watch();
    const a = watched(A);
    g.add(a.entry);
    const t0 = Date.now();
    const times: number[] = [];
    let n = 0;
    while (a.w.destroyed === 0 && Date.now() - t0 < 6000) {
      await g.look();
      if (m.log().length > n) { n = m.log().length; times.push(Date.now() - t0); }
      await sleep(50);
    }
    const took = Date.now() - t0;
    expect(times).toHaveLength(WATCH_RULES.killsBeforeDestroy);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(WATCH_RULES.msBetweenKills - 20);
    expect(times[1] - times[0]).toBeLessThan(WATCH_RULES.msBetweenKills + 300);
    expect(a.w.destroyed).toBe(1);
    expect(took).toBeLessThan(2 * WATCH_RULES.msBetweenKills + 500);
    expect(a.w.notes.at(-1)).toMatch(/kept holding the card and was destroyed/);
    expect(a.w.atFault.every(Boolean)).toBe(true);
  }, 20_000);

  it('G3: still under the reserve 3 s after the first kill destroys, even after only two kills', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.card([[1001, A, 5000]]);
    const g = m.watch();
    const a = watched(A);
    g.add(a.entry);
    await g.look();                                   // kill 1 at 0
    await sleep(1600); await g.look();               // kill 2 at 1.6 s
    expect(m.log()).toHaveLength(2);
    await sleep(1600); await g.look();               // 3.2 s after the first: destroyed, no third kill
    expect(a.w.destroyed).toBe(1);
    expect(m.log()).toHaveLength(2);
  }, 20_000);

  it('G5: a kill that fails destroys the container at once', async () => {
    const m = machine();
    m.set('free', '30\n');
    m.set('killcode', '1');
    m.card([[1001, A, 5000]]);
    const g = m.watch();
    const a = watched(A);
    g.add(a.entry);
    await g.look();
    expect(m.log()).toEqual(['exec 1']);
    expect(a.w.destroyed).toBe(1);
    expect(a.w.notes.join(' ')).toMatch(/kill failed/);
  });

  it('the defaults: a look every 20 ms, 1024 MiB of card and 4096 MiB of host kept free; JOB_GPU_WATCH_MS under 10 refused', () => {
    expect(gpuWatchConfig({})).toEqual({ cardReserveMb: 1024, hostReserveMb: 4096, intervalMs: 20 });
    expect(() => gpuWatchConfig({ JOB_GPU_WATCH_MS: '5' })).toThrow(/JOB_GPU_WATCH_MS/);
    expect(WATCH_RULES).toMatchObject({ killsBeforeDestroy: 3, underMsBeforeDestroy: 3000, msBetweenKills: 1000 });
  });
});

describe('the stream of readings and the kill shell (fault 1 of section 2.2: acting sooner)', () => {
  it('a card that falls under the reserve is acted on from the stream, without any look being called; the kill goes through the shell kept in the container', async () => {
    const m = machine();
    m.card([[1001, A, 5000]]);
    const g = m.watch({ stream: true, killShell: true, auto: true });
    const a = watched(A);
    g.add(a.entry);
    await sleep(300);
    expect(m.log()).toEqual([]);
    const t0 = Date.now();
    m.set('free', '30\n');
    while (m.log().length === 0 && Date.now() - t0 < 3000) await sleep(5);
    const took = Date.now() - t0;
    console.log(`[host-fix-day2] from the card under the reserve to the kill, stand-ins: ${took} ms`);
    expect(m.log()).toEqual(['shell 1']);
    expect(took).toBeLessThan(250);
    g.remove(A);
  }, 20_000);
});
