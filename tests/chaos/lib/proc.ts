// One program of the stack under test, as a separate process: started, stopped (SIGTERM), killed (SIGKILL), frozen
// (SIGSTOP) and thawed (SIGCONT) at a chosen moment, and restarted by a supervisor as a process manager would (the repo
// names none: tests/chaos/README.md). Every process the suite starts carries CHAOS_RUN=<run id> and CHAOS_PROC=<name>
// in its environment, so the leftovers check can find it and anything it started with that environment.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

export interface ProcSpec {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** A line that says it is ready; its first group, if any, is kept (a port). */
  ready: RegExp;
  readyMs?: number;
  /** Restart it when it ends without being asked to (as a process manager would), after this many ms. null: never. */
  restartAfterMs: number | null;
  logFile: string;
}

export interface ProcEvent { at: number; proc: string; what: string }

export class ManagedProc {
  child: ChildProcess | null = null;
  readyValue: string | null = null;
  /** Every pid this program has had (its restarts). */
  readonly pids: number[] = [];
  readonly lines: string[] = [];
  starts = 0;
  private wanted = false;
  private heldDown = false;
  private frozen = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private log: fs.WriteStream;

  constructor(readonly spec: ProcSpec, private readonly events: ProcEvent[]) {
    this.log = fs.createWriteStream(spec.logFile, { flags: 'a' });
  }

  private note(what: string) { this.events.push({ at: Date.now(), proc: this.spec.name, what }); this.log.write(`### ${new Date().toISOString()} ${what}\n`); }

  get pid(): number | null { return this.child && this.child.exitCode === null && this.child.signalCode === null ? this.child.pid ?? null : null; }
  get running(): boolean { return this.pid !== null; }

  async start(): Promise<void> {
    if (this.running) return;
    this.wanted = true;
    this.heldDown = false;
    this.starts += 1;
    const child = spawn(this.spec.command, this.spec.args, { cwd: this.spec.cwd, env: this.spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    if (child.pid) this.pids.push(child.pid);
    this.note(`start pid=${child.pid}`);
    const onData = (d: Buffer) => {
      const s = d.toString();
      this.log.write(s);
      for (const l of s.split('\n')) if (l) { this.lines.push(l); if (this.lines.length > 4000) this.lines.splice(0, 1000); }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code, sig) => {
      this.note(`exit code=${code} signal=${sig}`);
      this.frozen = false;
      if (this.wanted && !this.heldDown && this.spec.restartAfterMs !== null) {
        this.restartTimer = setTimeout(() => { this.restartTimer = null; if (this.wanted && !this.heldDown) void this.start().catch((e) => this.note(`restart failed: ${String(e).slice(0, 300)}`)); }, this.spec.restartAfterMs);
      }
    });
    await new Promise<void>((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => { cleanup(); reject(new Error(`${this.spec.name} not ready in ${this.spec.readyMs ?? 90_000} ms:\n${buf.slice(-2000)}`)); }, this.spec.readyMs ?? 90_000);
      const on = (d: Buffer) => { buf += d.toString(); const m = buf.match(this.spec.ready); if (m) { this.readyValue = m[1] ?? null; cleanup(); resolve(); } };
      const onExit = (code: number | null) => { cleanup(); reject(new Error(`${this.spec.name} exited (${code}) before it was ready:\n${buf.slice(-2000)}`)); };
      const cleanup = () => { clearTimeout(t); child.stdout?.off('data', on); child.stderr?.off('data', on); child.off('exit', onExit); };
      child.stdout?.on('data', on);
      child.stderr?.on('data', on);
      child.once('exit', onExit);
    });
    this.note('ready');
  }

  /** A signal to the process itself (not its children: a kill as the kernel or a person would make it). */
  signal(sig: NodeJS.Signals): void {
    const pid = this.pid;
    if (!pid) return;
    if (sig === 'SIGKILL' && this.frozen) this.frozen = false;
    this.note(`signal ${sig}`);
    try { process.kill(pid, sig); } catch { /* gone */ }
  }

  kill(): void { this.signal('SIGKILL'); }
  freeze(): void { if (this.pid) { this.frozen = true; this.signal('SIGSTOP'); } }
  thaw(): void { if (this.frozen) { this.frozen = false; this.signal('SIGCONT'); } }

  /** Kept down: not restarted until start() is called. */
  holdDown(): void { this.heldDown = true; if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; } }

  /** Waits until it has exited (true) or `ms` passed (false). */
  waitExit(ms: number): Promise<boolean> {
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null) return Promise.resolve(true);
    return new Promise((r) => { const t = setTimeout(() => r(false), ms); c.once('exit', () => { clearTimeout(t); r(true); }); });
  }

  /** Waits until it is running and ready again (after a supervisor restart), or `ms` passed. */
  async waitReady(ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const last = [...this.events].reverse().find((e) => e.proc === this.spec.name && (e.what === 'ready' || e.what.startsWith('start') || e.what.startsWith('exit')));
      if (this.running && last?.what === 'ready') return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  /** A normal stop (SIGTERM), then SIGKILL after `graceMs`. Not restarted. */
  async stop(graceMs = 20_000): Promise<void> {
    this.wanted = false;
    this.holdDown();
    this.thaw();
    if (!this.running) return;
    this.signal('SIGTERM');
    if (!(await this.waitExit(graceMs))) { this.signal('SIGKILL'); await this.waitExit(5000); }
  }

  close(): void { this.log.end(); }
}
