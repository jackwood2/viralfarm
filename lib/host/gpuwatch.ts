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
//   the cards' free memory is read every JOB_GPU_WATCH_MS (20) by ONE long-running `nvidia-smi -lms` (no process
//   started per look; a one-shot read every 250 ms if that stream stops). When a card's free memory falls under
//   JOB_GPU_CARD_RESERVE_MB, NVML's list of the processes on the card (with each one's card memory) is read, each mapped
//   to its container by its control group:
//     - the container whose processes hold the most card memory of everything on the card, if it is a watched one, is
//       the one at fault: only its processes are killed (another watched job on the card is left alone), and for a
//       second after a kill nothing new is judged (the killed process leaves NVML's list before its memory is freed);
//     - otherwise (a process that is not ours holds the most, or the memory per process cannot be read) every watched
//       container holding the card has its processes killed, and the job is NOT at fault (the caller does not charge
//       its customer for it: lib/render returns what the render paid).
//   The kill goes through a shell kept open in each watched container as the job's user (`docker exec -i`, started
//   with the watch), so it takes a few milliseconds; a `docker exec` per kill if that shell is gone. Killing Chrome's
//   GPU process frees its card memory and loses the page's WebGL context, which the engine refuses to draw after: the
//   render fails, readably. A container killed this way 3 times, or still holding the card under the reserve 3 s
//   after the first kill, or whose kill fails, is destroyed.
//   It FAILS CLOSED: the card's memory unreadable, or the list of its processes unreadable while the card is under the
//   reserve: the watched containers concerned are destroyed (not at fault); the card under the reserve for 3 s with no
//   process of a watched container found on it (the card filled by others, or our processes not recognised): destroyed
//   (not at fault).
//   Every look also reads the host's MemAvailable: under JOB_GPU_HOST_RESERVE_MB every watched container is destroyed
//   (not at fault: the host's memory is not attributable).
//
// Residual (measured, docs/research/render-gpu-memory-2026-12-05.md): a film that asks for the card's memory in one
// burst fills it within one look; the driver then spills to the host at about 6.5 GB/s until the kill takes effect, so
// the host loses that rate times the delay (the look, the list, the kill, the process's end) beyond the container's
// limit. The watchdog runs on the event loop of the process that started the container: a stall there delays it. A
// film cannot hide its GPU process from NVML, but native code (a renderer exploit) could use the card in a way this was
// not measured against.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HostError } from './types';

export interface GpuWatchConfig { cardReserveMb: number; hostReserveMb: number; intervalMs: number }

const SETTINGS = { cardReserveMb: ['JOB_GPU_CARD_RESERVE_MB', 1024], hostReserveMb: ['JOB_GPU_HOST_RESERVE_MB', 4096], intervalMs: ['JOB_GPU_WATCH_MS', 20] } as const;
/** The shortest JOB_GPU_WATCH_MS taken (nvidia-smi's own loop). */
const MIN_INTERVAL_MS = 10;

/** The watchdog's fixed rules (tested in tests/host-fix-day2-gpu-watch.spec.ts). */
export const WATCH_RULES = {
  /** A container whose processes were killed this many times is destroyed at the next look under the reserve. */
  killsBeforeDestroy: 3,
  /** A container still holding the card under the reserve this long after its first kill is destroyed. */
  underMsBeforeDestroy: 3000,
  /** The least time between two kills of one container's processes (the last kill taking effect). */
  msBetweenKills: 1000,
  /** How long a kill through the container's shell may take before it counts as failed. */
  killAnswerMs: 2000,
  /** The stream of readings silent this long: the one-shot read takes over. */
  streamSilentMs: 250,
} as const;

/** PLACEHOLDERS, not decisions: sized for one 6 GB card on a 32 GB machine (the research file). */
export function gpuWatchConfig(env: Record<string, string | undefined> = process.env): GpuWatchConfig {
  const out = {} as Record<keyof GpuWatchConfig, number>;
  for (const [k, [name, def]] of Object.entries(SETTINGS) as [keyof GpuWatchConfig, readonly [string, number]][]) {
    const raw = env[name];
    const v = raw === undefined || raw === '' ? def : Number(raw);
    const min = k === 'intervalMs' ? MIN_INTERVAL_MS : 0;
    if (!Number.isInteger(v) || v < min || v > 1_000_000) throw new HostError('bad-input', `${name} must be a whole number${min ? ` from ${min}` : ''}, not ${JSON.stringify(raw)}`);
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
  /**
   * Records what the watchdog did, for the caller's error message. `jobAtFault`: true when the container's own
   * processes held the most card memory (what it did is provable against the job); false otherwise.
   */
  note(text: string, jobAtFault?: boolean): void;
  destroy(): Promise<void>;
}

export interface GpuWatchOptions {
  /** Where /proc is read (the host's processes, meminfo). Tests give a folder of their own. Default `/proc`. */
  procRoot?: string;
  /** Read the cards through one long-running `nvidia-smi -lms` (default true); false: a one-shot read per interval. */
  stream?: boolean;
  /** Keep a shell open in each watched container for the kills (default true). */
  killShell?: boolean;
  /** false: no timer and no stream, a look only when `look` is called (tests that hold every step). Default true. */
  auto?: boolean;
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

/** A process on a card: its host pid and the card memory it holds (null when NVML cannot say). */
export interface CardProcess { pid: number; usedMb: number | null }

/** Parses `nvidia-smi -q -d PIDS`: every process listed, with its "Used GPU Memory". */
export function parseCardProcesses(out: string): CardProcess[] {
  const procs: CardProcess[] = [];
  const blocks = out.split(/(?=Process ID\s*:)/);
  for (const b of blocks) {
    const id = /^Process ID\s*:\s*(\d+)/.exec(b);
    if (!id) continue;
    const used = /Used GPU Memory\s*:\s*(\d+)\s*MiB/.exec(b);
    procs.push({ pid: Number(id[1]), usedMb: used ? Number(used[1]) : null });
  }
  return procs;
}

/** Every process NVML lists on any card (graphics and compute); null if the list cannot be read. */
export async function cardProcesses(env: NodeJS.ProcessEnv): Promise<CardProcess[] | null> {
  const r = await run('nvidia-smi', ['-q', '-d', 'PIDS'], 5000, env);
  if (r.code !== 0) return null;
  return parseCardProcesses(r.out);
}

/** The container id a host process belongs to (its control group names it), or null. */
function containerOf(proc: string, pid: number): string | null {
  try { const m = /(?:docker-|\/docker\/)([0-9a-f]{64})/.exec(fs.readFileSync(path.join(proc, String(pid), 'cgroup'), 'utf8')); return m ? m[1] : null; } catch { return null; }
}
/** The process's pid inside its own pid namespace (the last of NSpid). */
function innerPid(proc: string, pid: number): number | null {
  try { const m = /^NSpid:\s*([\d\s]+)$/m.exec(fs.readFileSync(path.join(proc, String(pid), 'status'), 'utf8')); const v = m ? m[1].trim().split(/\s+/).map(Number) : []; return v.length ? v[v.length - 1] : null; } catch { return null; }
}
function memAvailableMb(proc: string): number | null {
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync(path.join(proc, 'meminfo'), 'utf8')); return m ? Math.floor(Number(m[1]) / 1024) : null; } catch { return null; }
}

interface Entry extends Watched {
  kills: number; lastKill: number; underSince: number | null; lastAtFault: boolean;
  /** The shell kept open in the container for kills, its unread answers, and the one waiting for an answer. */
  shell: ChildProcess | null; shellOut: string; answer: ((code: number | null) => void) | null;
}

/** One group of processes on the card: a container's (watched or not), or one process outside any container. */
interface Group { entry: Entry | null; inner: number[]; usedMb: number | null }

export class GpuWatch {
  private readonly watched = new Map<string, Entry>();
  private timer: NodeJS.Timeout | null = null;
  private every = Infinity;
  private busy = false;
  private readonly proc: string;
  private stream: ChildProcess | null = null;
  private streamAt = 0;
  private streamFree: number[] = [];
  private streamRestartAt = 0;
  /** When the watchdog last killed anything: for a second after, the card's memory is still being freed (below). */
  private lastKillAt = 0;
  private lastKilled: Entry | null = null;

  constructor(private readonly env: NodeJS.ProcessEnv, private readonly opts: GpuWatchOptions = {}) {
    this.proc = opts.procRoot ?? '/proc';
  }

  get size() { return this.watched.size; }

  add(w: Watched) {
    const e: Entry = { ...w, kills: 0, lastKill: 0, underSince: null, lastAtFault: false, shell: null, shellOut: '', answer: null };
    this.watched.set(w.id, e);
    if (this.opts.killShell !== false) this.openShell(e);
    if (this.opts.auto === false) return;
    // one look for every watched container, as often as the most demanding of them asks
    const every = Math.min(...[...this.watched.values()].map((x) => x.cfg.intervalMs));
    if (this.timer && every < this.every) { clearInterval(this.timer); this.timer = null; this.closeStream(); }
    if (!this.timer) {
      this.every = every;
      const tick = this.opts.stream === false ? every : Math.max(every, WATCH_RULES.streamSilentMs);
      this.timer = setInterval(() => void this.tick(), tick);
      this.timer.unref();
    }
    if (this.opts.stream !== false) this.openStream();
  }

  remove(id: string) {
    const e = this.watched.get(id);
    if (e) { e.answer?.(null); e.answer = null; try { e.shell?.kill('SIGKILL'); } catch { /* gone */ } e.shell = null; }
    this.watched.delete(id);
    if (!this.watched.size) {
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      this.closeStream();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // The readings
  // ---------------------------------------------------------------------------------------------

  /** One long-running nvidia-smi printing `index, free` for every card every interval; each line is acted on. */
  private openStream() {
    if (this.stream || !this.watched.size || Date.now() < this.streamRestartAt) return;
    this.streamRestartAt = Date.now() + 1000;
    let p: ChildProcess;
    try { p = spawn('nvidia-smi', ['--query-gpu=index,memory.free', '--format=csv,noheader,nounits', `-lms=${this.every}`], { env: this.env, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return; }
    this.stream = p;
    this.streamFree = [];
    let buf = '';
    p.stdout!.on('data', (b: Buffer) => {
      buf += b.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^(\d+),\s*(\d+)$/.exec(line);
        if (!m) continue;
        this.streamFree[Number(m[1])] = Number(m[2]);
        this.streamAt = Date.now();
        const free = this.streamFree.filter((x) => x !== undefined);
        void this.act(free);
      }
      if (buf.length > 4096) buf = '';
    });
    const gone = () => { if (this.stream === p) { this.stream = null; this.streamAt = 0; } };
    p.on('error', gone);
    p.on('close', gone);
  }

  private closeStream() {
    const p = this.stream;
    this.stream = null;
    this.streamAt = 0;
    try { p?.kill('SIGKILL'); } catch { /* gone */ }
  }

  /** The timer: the one-shot look when the stream is not answering (or not used); the stream restarted. */
  private async tick() {
    if (this.opts.stream !== false && this.stream && Date.now() - this.streamAt < WATCH_RULES.streamSilentMs) return;
    if (this.opts.stream !== false) this.openStream();
    await this.look();
  }

  /** One look with a one-shot read of the cards (the timer's when the stream is silent; tests call it directly). */
  async look(): Promise<void> {
    if (this.busy || !this.watched.size) return;
    await this.act(await cardsFreeMb(this.env));
  }

  // ---------------------------------------------------------------------------------------------
  // The kills
  // ---------------------------------------------------------------------------------------------

  /** A shell in the container, as the job's user, that kills the pids it is given and says how it went. */
  private openShell(e: Entry) {
    let p: ChildProcess;
    try {
      p = spawn('docker', ['exec', '-i', '-u', e.user, e.name, 'sh', '-c', 'while read -r l; do kill -9 $l 2>/dev/null; echo "k $?"; done'], { env: this.env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return; }
    e.shell = p;
    p.stdout!.on('data', (b: Buffer) => {
      e.shellOut += b.toString();
      let i;
      while ((i = e.shellOut.indexOf('\n')) >= 0) {
        const m = /^k (\d+)$/.exec(e.shellOut.slice(0, i).trim());
        e.shellOut = e.shellOut.slice(i + 1);
        if (m && e.answer) { const a = e.answer; e.answer = null; a(Number(m[1])); }
      }
    });
    const gone = () => { if (e.shell === p) e.shell = null; if (e.answer) { const a = e.answer; e.answer = null; a(null); } };
    p.on('error', gone);
    p.on('close', gone);
    p.stdin!.on('error', () => undefined);
  }

  /** Kills `pids` (inside the container) as the job's user: through its shell, else one `docker exec`. True if it worked. */
  private async kill(e: Entry, pids: number[]): Promise<boolean> {
    const list = pids.filter((x) => Number.isSafeInteger(x) && x > 0).map(String);
    if (!list.length) return false;
    if (e.shell && !e.answer) {
      const code = await new Promise<number | null>((resolve) => {
        const t = setTimeout(() => { if (e.answer === done) { e.answer = null; resolve(null); } }, WATCH_RULES.killAnswerMs);
        const done = (c: number | null) => { clearTimeout(t); resolve(c); };
        e.answer = done;
        try { e.shell!.stdin!.write(`${list.join(' ')}\n`); } catch { e.answer = null; clearTimeout(t); resolve(null); }
      });
      if (code !== null) return code === 0;
    }
    const k = await run('docker', ['exec', '-u', e.user, e.name, 'kill', '-9', ...list], 10_000, this.env);
    return k.code === 0;
  }

  private async destroyEach(list: Entry[], why: (w: Entry) => string, jobAtFault = false) {
    for (const w of list) { w.note(why(w), jobAtFault); this.remove(w.id); }
    await Promise.all(list.map((w) => w.destroy().catch(() => undefined)));
  }

  // ---------------------------------------------------------------------------------------------
  // The rules
  // ---------------------------------------------------------------------------------------------

  /** One look's action on the cards' free memory (null: unreadable). */
  private async act(free: number[] | null): Promise<void> {
    if (this.busy || !this.watched.size) return;
    this.busy = true;
    try {
      const avail = memAvailableMb(this.proc);
      if (avail !== null) {
        const over = [...this.watched.values()].filter((w) => avail < w.cfg.hostReserveMb);
        if (over.length) await this.destroyEach(over, (w) => `the host's available memory fell to ${avail} MiB, under JOB_GPU_HOST_RESERVE_MB (${w.cfg.hostReserveMb}): the container with the graphics card was destroyed`);
        if (!this.watched.size) return;
      }
      if (!free || !free.length) { await this.destroyEach([...this.watched.values()], () => 'the graphics card\'s memory could not be read (nvidia-smi), so it could not be bounded: the container was destroyed'); return; }
      const low = Math.min(...free);
      const under = [...this.watched.values()].filter((w) => low < w.cfg.cardReserveMb);
      for (const w of this.watched.values()) if (!under.includes(w)) w.underSince = null;
      if (!under.length) return;
      // a kill made less than a second ago is still taking effect: the killed process is no longer listed while the
      // memory it held is still being freed, so another job would look like the one holding the most. Wait for it.
      // Only the job killed last may be acted on meanwhile: destroyed if it has had its three kills or 3 s.
      const reserveWhy = (w: Entry) => `the graphics card's free memory fell to ${low} MiB, under JOB_GPU_CARD_RESERVE_MB (${w.cfg.cardReserveMb}); past it the driver would take the host's memory, outside the container's limit`;

      if (Date.now() - this.lastKillAt < WATCH_RULES.msBetweenKills) {
        const w = this.lastKilled && this.watched.get(this.lastKilled.id) === this.lastKilled ? this.lastKilled : null;
        if (w && under.includes(w) && (w.kills >= WATCH_RULES.killsBeforeDestroy || (w.underSince !== null && Date.now() - w.underSince > WATCH_RULES.underMsBeforeDestroy))) {
          w.note(`${reserveWhy(w)}: the container kept holding the card and was destroyed`, w.lastAtFault);
          this.remove(w.id);
          await w.destroy().catch(() => undefined);
        }
        return;
      }
      // the card is nearly full: who holds it?
      const procs = await cardProcesses(this.env);
      if (!procs) {
        // it fails closed: what cannot be listed cannot be bounded
        await this.destroyEach(under, (w) => `${reserveWhy(w)}, and the processes on the card could not be listed (nvidia-smi), so it could not be bounded: the container was destroyed`);
        return;
      }
      const groups = new Map<string, Group>();
      for (const p of procs) {
        const id = containerOf(this.proc, p.pid);
        const key = id ?? `pid:${p.pid}`;
        let g = groups.get(key);
        if (!g) { g = { entry: id ? this.watched.get(id) ?? null : null, inner: [], usedMb: 0 }; groups.set(key, g); }
        if (g.entry) { const inner = innerPid(this.proc, p.pid); if (inner !== null) g.inner.push(inner); }
        g.usedMb = g.usedMb === null || p.usedMb === null ? null : g.usedMb + p.usedMb;
      }
      const ours = [...groups.values()].filter((g) => g.entry && under.includes(g.entry) && g.inner.length);
      const now = Date.now();
      if (!ours.length) {
        // nothing of ours holds the card: it was filled by others, or our processes were not recognised. Watched
        // containers on it cannot be bounded: after the same 3 s, they are destroyed (it fails closed)
        const gone = under.filter((w) => { w.underSince ??= now; return now - w.underSince > WATCH_RULES.underMsBeforeDestroy; });
        if (gone.length) await this.destroyEach(gone, (w) => `${reserveWhy(w)} for ${WATCH_RULES.underMsBeforeDestroy / 1000} s, and no process of this container could be found on the card (filled by processes that are not ours, or ours not recognised), so it could not be bounded: the container was destroyed`);
        return;
      }
      // the one at fault: the group holding the most card memory, if that is one of ours (and NVML says every use)
      const all = [...groups.values()];
      const top = all.every((g) => g.usedMb !== null) ? all.reduce((a, b) => (b.usedMb! > a.usedMb! ? b : a)) : null;
      const culprit = top && ours.includes(top) ? top : null;
      const targets = culprit ? [culprit] : ours;
      for (const w of under) if (!targets.some((g) => g.entry === w)) w.underSince = null;
      const atFault = culprit !== null;
      const whose = culprit
        ? `; its processes held the most of the card (${culprit.usedMb} MiB)`
        : top ? `; the most of the card (${top.usedMb} MiB) was held by processes that are not this job's` : '; the card memory each process holds could not be read';

      await Promise.all(targets.map(async (g) => {
        const w = g.entry!;
        if (!this.watched.has(w.id)) return;
        const why = `${reserveWhy(w)}${whose}`;
        if (w.kills >= WATCH_RULES.killsBeforeDestroy || (w.underSince !== null && now - w.underSince > WATCH_RULES.underMsBeforeDestroy)) {
          w.note(`${why}: the container kept holding the card and was destroyed`, atFault);
          this.remove(w.id);
          await w.destroy().catch(() => undefined);
          return;
        }
        if (now - w.lastKill < WATCH_RULES.msBetweenKills) return;   // the last kill is still taking effect
        w.kills += 1;
        w.lastKill = now;
        w.lastAtFault = atFault;
        this.lastKillAt = Date.now();
        this.lastKilled = w;
        w.underSince ??= now;
        w.note(`${why}: its processes on the card were killed (${g.inner.length})`, atFault);
        if (!(await this.kill(w, g.inner))) {
          w.note('the kill failed: the container was destroyed', atFault);
          this.remove(w.id);
          await w.destroy().catch(() => undefined);
        }
      }));
    } finally {
      this.busy = false;
    }
  }
}
