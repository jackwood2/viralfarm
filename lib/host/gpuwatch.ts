// The graphics card's memory watchdog for job containers started with the `gpu` option (F1 of
// docs/verification/sandbox-gpu-2026-12-04.md; measurements in docs/research/render-gpu-memory-2026-12-05.md).
//
// What it bounds, and why it has to be here: a film's WebGL textures past the card's own memory are kept by the NVIDIA
// driver in the HOST's memory, allocated by the kernel driver and NOT charged to the container's memory cgroup, so
// `--memory` does not bound them (measured: 8000 MiB of textures in a 1 GB container, host -5632 MiB, cgroup 255 MiB).
// No Chrome flag bounds it (--force-gpu-mem-available-mb: no effect; ANGLE on Vulkan: still spills), NVML's per-process
// memory counts the card only, and the kernel driver's allocations cannot be charged to a cgroup without changing the
// host. What was measured to hold: the driver spills only once the CARD is full (textures up to the card's free memory
// took no host memory beyond the cgroup's own count). So the watchdog keeps the card from ever filling:
//
//   every JOB_GPU_WATCH_MS it reads each card's free memory (nvidia-smi, ~25 ms). When a card's free memory falls under
//   JOB_GPU_CARD_RESERVE_MB, every process of a watched container that holds a card (NVML's list, mapped to the
//   container by its control group, signalled by its pid inside the container, as the job's user) is killed at once.
//   Killing Chrome's GPU process frees its card memory and loses the page's WebGL context, which the engine refuses to
//   draw after: the render fails, readably. A container whose processes were killed this way 3 times, or that still
//   holds a card under the reserve 3 s after the first kill, is destroyed.
//   Every look also reads the host's MemAvailable: under JOB_GPU_HOST_RESERVE_MB every watched container is destroyed.
//   If the card cannot be read while containers are watched, they are destroyed (it fails closed).
//
// Residual: the memory a film can allocate between two looks plus the kill (about 0.5 s at the ~530 MiB/s measured)
// must fit in the reserve, or that much spills to the host until the kill. Another tenant's processes (a container
// this process did not start, the desktop) are never killed, so a card they fill makes every watched container's
// processes the ones killed: one job per card is the safe use. A film cannot hide its GPU process from NVML, but native
// code (a renderer exploit) could use the card in a way this was not measured against.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { HostError } from './types';

export interface GpuWatchConfig { cardReserveMb: number; hostReserveMb: number; intervalMs: number }

const SETTINGS = { cardReserveMb: ['JOB_GPU_CARD_RESERVE_MB', 1024], hostReserveMb: ['JOB_GPU_HOST_RESERVE_MB', 4096], intervalMs: ['JOB_GPU_WATCH_MS', 200] } as const;

/** PLACEHOLDERS, not decisions: sized for one 6 GB card on a 32 GB machine (the research file). */
export function gpuWatchConfig(env: Record<string, string | undefined> = process.env): GpuWatchConfig {
  const out = {} as Record<keyof GpuWatchConfig, number>;
  for (const [k, [name, def]] of Object.entries(SETTINGS) as [keyof GpuWatchConfig, readonly [string, number]][]) {
    const raw = env[name];
    const v = raw === undefined || raw === '' ? def : Number(raw);
    if (!Number.isInteger(v) || v < (k === 'intervalMs' ? 50 : 0) || v > 1_000_000) throw new HostError('bad-input', `${name} must be a whole number${k === 'intervalMs' ? ' from 50' : ''}, not ${JSON.stringify(raw)}`);
    out[k] = v;
  }
  return out;
}

/** What the watchdog needs of a container. */
export interface Watched {
  /** Docker's full container id (64 hex digits). */
  id: string;
  name: string;
  /** The job's user (uid:gid), the one that kills inside the container. */
  user: string;
  /** The reserves this container is held to (the settings when it started). */
  cfg: GpuWatchConfig;
  /** Records what the watchdog did, for the caller's error message. */
  note(text: string): void;
  destroy(): Promise<void>;
}

interface Run { code: number | null; out: string }
function run(cmd: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try { p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve({ code: null, out: '' }); return; }
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (b: Buffer) => { if (out.length < 1 << 20) out += b.toString(); });
    p.on('error', () => { clearTimeout(t); resolve({ code: null, out: '' }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

/** The card's free memory, per card index. Null if it cannot be read. */
export async function cardsFreeMb(env: NodeJS.ProcessEnv): Promise<number[] | null> {
  const r = await run('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], 5000, env);
  if (r.code !== 0) return null;
  const v = r.out.split('\n').map((l) => l.trim()).filter(Boolean).map(Number);
  return v.length && v.every((x) => Number.isFinite(x)) ? v : null;
}

/** Host pids of every process NVML lists on any card (graphics and compute). */
async function cardPids(env: NodeJS.ProcessEnv): Promise<number[]> {
  const r = await run('nvidia-smi', ['-q', '-d', 'PIDS'], 5000, env);
  return [...r.out.matchAll(/Process ID\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
}

/** The container id a host process belongs to (its control group names it), or null. */
function containerOf(pid: number): string | null {
  try { const m = /(?:docker-|\/docker\/)([0-9a-f]{64})/.exec(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8')); return m ? m[1] : null; } catch { return null; }
}
/** The process's pid inside its own pid namespace (the last of NSpid). */
function innerPid(pid: number): number | null {
  try { const m = /^NSpid:\s*([\d\s]+)$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); const v = m ? m[1].trim().split(/\s+/).map(Number) : []; return v.length ? v[v.length - 1] : null; } catch { return null; }
}
function memAvailableMb(): number | null {
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8')); return m ? Math.floor(Number(m[1]) / 1024) : null; } catch { return null; }
}

export class GpuWatch {
  private readonly watched = new Map<string, Watched & { kills: number; lastKill: number; underSince: number | null }>();
  private timer: NodeJS.Timeout | null = null;
  private every = Infinity;
  private busy = false;

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  get size() { return this.watched.size; }

  add(w: Watched) {
    this.watched.set(w.id, { ...w, kills: 0, lastKill: 0, underSince: null });
    // one look for every watched container, as often as the most demanding of them asks
    const every = Math.min(...[...this.watched.values()].map((x) => x.cfg.intervalMs));
    if (this.timer && every < this.every) { clearInterval(this.timer); this.timer = null; }
    if (!this.timer) { this.every = every; this.timer = setInterval(() => void this.look(), every); this.timer.unref(); }
  }

  remove(id: string) {
    this.watched.delete(id);
    if (!this.watched.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  private async destroyEach(list: Watched[], why: (w: Watched) => string) {
    for (const w of list) { w.note(why(w)); this.remove(w.id); }
    await Promise.all(list.map((w) => w.destroy().catch(() => undefined)));
  }

  /** One look: the host's memory, each card's free memory, and the action. Exported for tests through `lookNow`. */
  async look(): Promise<void> {
    if (this.busy || !this.watched.size) return;
    this.busy = true;
    try {
      const avail = memAvailableMb();
      if (avail !== null) {
        const over = [...this.watched.values()].filter((w) => avail < w.cfg.hostReserveMb);
        if (over.length) await this.destroyEach(over, (w) => `the host's available memory fell to ${avail} MiB, under JOB_GPU_HOST_RESERVE_MB (${w.cfg.hostReserveMb}): the container with the graphics card was destroyed`);
        if (!this.watched.size) return;
      }
      const free = await cardsFreeMb(this.env);
      if (!free) { await this.destroyEach([...this.watched.values()], () => 'the graphics card\'s memory could not be read (nvidia-smi), so it could not be bounded: the container was destroyed'); return; }
      const low = Math.min(...free);
      const under = [...this.watched.values()].filter((w) => low < w.cfg.cardReserveMb);
      for (const w of this.watched.values()) if (!under.includes(w)) w.underSince = null;
      if (!under.length) return;
      // the card is nearly full: whatever of ours holds a card is killed before the driver starts spilling to the host
      const byContainer = new Map<string, number[]>();
      for (const pid of await cardPids(this.env)) {
        const id = containerOf(pid);
        if (!id || !under.some((w) => w.id === id)) continue;
        const inner = innerPid(pid);
        if (inner !== null) byContainer.set(id, [...(byContainer.get(id) ?? []), inner]);
      }
      await Promise.all([...byContainer].map(async ([id, pids]) => {
        const w = this.watched.get(id);
        if (!w) return;
        const why = `the graphics card's free memory fell to ${low} MiB, under JOB_GPU_CARD_RESERVE_MB (${w.cfg.cardReserveMb}); past it the driver would take the host's memory, outside the container's limit`;
        const now = Date.now();
        if (w.kills >= 3 || (w.underSince !== null && now - w.underSince > 3000)) {
          w.note(`${why}: the container kept holding the card and was destroyed`);
          this.remove(id);
          await w.destroy().catch(() => undefined);
          return;
        }
        if (now - w.lastKill < 1000) return;   // the last kill is still taking effect
        w.kills += 1;
        w.lastKill = now;
        w.underSince ??= now;
        w.note(`${why}: its processes on the card were killed (${pids.length})`);
        const k = await run('docker', ['exec', '-u', w.user, w.name, 'kill', '-9', ...pids.map(String)], 10_000, this.env);
        if (k.code !== 0) { this.remove(id); await w.destroy().catch(() => undefined); }
      }));
      for (const w of under) if (!byContainer.has(w.id)) w.underSince = null;
    } finally {
      this.busy = false;
    }
  }
}
