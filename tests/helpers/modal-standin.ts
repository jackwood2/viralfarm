// A local stand-in for the parts of Modal's API lib/host's Modal adapter uses (lib/host/modal.ts, ModalApi), for the
// adapter's own logic offline: no network, no money. It is NOT a container: it understands the few commands the adapter
// itself issues (its wrapper, the work folder's creation, the lease, the kill, tar in and out) and hands anything else
// to a handler a test registers. Faults are set by the tests: creation failing (transient or not), a Sandbox ending on
// its own with a reason, a kill that cannot run, a crafted archive coming out.
import { packTar, unpackTarStrict, type ExecRef, type ModalApi, type SandboxRef, type SandboxSpec, type SandboxState } from '../../lib/host';

/** An async queue of byte chunks: what a fake process writes, what the adapter reads. */
class Channel implements AsyncIterable<Uint8Array> {
  private items: Uint8Array[] = [];
  private waiting: ((r: IteratorResult<Uint8Array>) => void) | null = null;
  private failWaiting: ((e: unknown) => void) | null = null;
  private closed = false;
  private error: unknown = null;
  cancelled = false;
  push(b: Uint8Array | string) {
    if (this.closed || this.cancelled) return;
    const v = typeof b === 'string' ? Buffer.from(b) : b;
    if (this.waiting) { const w = this.waiting; this.waiting = null; this.failWaiting = null; w({ value: v, done: false }); } else this.items.push(v);
  }
  close() { this.closed = true; if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); } }
  fail(e: unknown) { this.error = e; this.closed = true; if (this.failWaiting) { const f = this.failWaiting; this.waiting = null; this.failWaiting = null; f(e); } }
  cancel() { this.cancelled = true; this.items = []; this.close(); }
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.error) return Promise.reject(this.error);
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => { this.waiting = resolve; this.failWaiting = reject; });
      },
    };
  }
}

/** One command running in a fake Sandbox. */
export class FakeProc {
  readonly stdout = new Channel();
  readonly stderr = new Channel();
  code: number | null = null;
  private resolveWait!: (c: number) => void;
  private rejectWait!: (e: unknown) => void;
  readonly done: Promise<number>;
  constructor(readonly argv: string[], readonly cmd: string[], readonly uid: number, readonly limits: Record<string, string>, readonly stdin: Buffer, readonly env: Record<string, string>, readonly workdir: string | undefined) {
    this.done = new Promise((res, rej) => { this.resolveWait = res; this.rejectWait = rej; });
    this.done.catch(() => undefined);
  }
  get running() { return this.code === null; }
  out(s: string | Buffer) { this.stdout.push(s); }
  err(s: string | Buffer) { this.stderr.push(s); }
  exit(code: number) { if (this.code !== null) return; this.code = code; this.stdout.close(); this.stderr.close(); this.resolveWait(code); }
  /** The Sandbox went away under it. */
  lost(e: unknown) { if (this.code !== null) return; this.code = -1; this.stdout.fail(e); this.stderr.fail(e); this.rejectWait(e); }
}

export type Handler = (p: FakeProc, sb: FakeSandbox) => void | Promise<void>;

/** Splits the adapter's wrapper (prlimit ... -- setpriv ... -- cmd) from the command; root when there is none. */
export function unwrap(argv: string[]): { uid: number; limits: Record<string, string>; cmd: string[]; setpriv: string[] } {
  let rest = argv, uid = 0;
  const limits: Record<string, string> = {};
  let setpriv: string[] = [];
  if (rest[0] === 'prlimit') {
    const i = rest.indexOf('--');
    for (const a of rest.slice(1, i)) { const m = /^--([a-z]+)=(.*)$/.exec(a); if (m) limits[m[1]] = m[2]; }
    rest = rest.slice(i + 1);
  }
  if (rest[0] === 'setpriv') {
    const i = rest.indexOf('--');
    setpriv = rest.slice(1, i);
    for (const a of setpriv) { const m = /^--reuid=(\d+)$/.exec(a); if (m) uid = Number(m[1]); }
    rest = rest.slice(i + 1);
  }
  if (rest[0] === 'sh' && rest[3] === 'vf-job') rest = rest.slice(4);   // the wrapper's clean-up of Modal's variables
  return { uid, limits, cmd: rest, setpriv };
}

export class FakeSandbox implements SandboxRef {
  readonly id: string;
  running = true;
  reason: string | null = null;
  /** The work folder's files (the only folder the stand-in models). */
  files = new Map<string, Buffer>();
  readonly procs = new Set<FakeProc>();
  readonly execs: { argv: string[]; uid: number; cmd: string[]; limits: Record<string, string>; env?: Record<string, string>; workdir?: string; stdin: Buffer }[] = [];
  leaseTouches = 0;
  terminateCalls = 0;
  /** When set, `tar -c` hands this out instead of the work folder (a crafted archive); `tarErr` on its stderr. */
  tarOut: Buffer | null = null;
  tarErr = '';
  /** false: the job's kill exits 1 (as if it could not start). 'hang': it never answers. */
  killWorks: boolean | 'hang' = true;
  /** exec throws this (a transport fault) while set. */
  execFault: Error | null = null;
  readonly createdAt = Date.now();
  endedAt: number | null = null;

  constructor(readonly api: ModalStandIn, readonly spec: SandboxSpec, n: number) {
    this.id = `sb-standin${String(n).padStart(6, '0')}`;
  }

  /** Ends the Sandbox as Modal would on its own (preemption, memory limit, its lifetime ...). */
  end(reason: string) {
    if (!this.running) return;
    this.running = false;
    this.reason = reason;
    this.endedAt = Date.now();
    for (const p of this.procs) p.lost(new Error(`Sandbox ${this.id} has finished (${reason})`));
    this.procs.clear();
  }

  async exec(argv: string[], o: { stdin?: Buffer; env?: Record<string, string>; workdir?: string }): Promise<ExecRef> {
    if (this.execFault) throw this.execFault;
    if (!this.running) throw new Error(`Sandbox ${this.id} has already finished`);
    const { uid, limits, cmd } = unwrap(argv);
    const stdin = o.stdin ?? Buffer.alloc(0);
    this.execs.push({ argv, uid, cmd, limits, env: o.env, workdir: o.workdir, stdin });
    const p = new FakeProc(argv, cmd, uid, limits, stdin, o.env ?? {}, o.workdir);
    this.procs.add(p);
    p.done.then(() => this.procs.delete(p), () => this.procs.delete(p));
    queueMicrotask(() => { void this.dispatch(p); });
    return { stdout: p.stdout, stderr: p.stderr, stdinDone: Promise.resolve(), wait: () => p.done, cancel: () => { p.stdout.cancel(); p.stderr.cancel(); } };
  }

  private async dispatch(p: FakeProc) {
    const [c, ...a] = p.cmd;
    const h = this.api.handlers.get(c);
    try {
      if (h) { await h(p, this); return; }
      if (c === 'sh' && /^install -d /.test(a[1] ?? '')) { p.exit(0); return; }   // the adapter's set-up (lib/host/modal.ts setupScript)
      if (c === 'touch' && a[0] === '/root/.vf-lease') { this.leaseTouches++; p.exit(0); return; }
      if (c === 'sh' && a[0] === '-c' && /kill -9 -1/.test(a[1] ?? '')) {
        if (this.killWorks === 'hang') return;
        if (!this.killWorks) { p.exit(1); return; }
        for (const q of [...this.procs]) if (q !== p && q.uid === p.uid && q.running) { q.exit(137); }
        p.exit(0);
        return;
      }
      if (c === 'tar' && a.includes('-x')) {
        try { for (const [n, b] of unpackTarStrict(p.stdin)) this.files.set(n, b); p.exit(0); } catch (e) { p.err(String((e as Error).message)); p.exit(2); }
        return;
      }
      if (c === 'tar' && a.includes('-c')) {
        const archive = this.tarOut ?? packTar(this.files);
        // in pieces, as a stream; stops if the reader cancels; the tar "blocks" (keeps running) until killed when cut
        for (let i = 0; i < archive.length; i += 700) {
          if (p.stdout.cancelled) return;          // left running, as a real tar blocked on a full pipe would be
          p.out(archive.subarray(i, i + 700));
          await new Promise((r) => setImmediate(r));
        }
        if (this.tarErr) p.err(this.tarErr);
        p.exit(0);
        return;
      }
      if (c === 'sleep') return;                   // runs until killed or the Sandbox ends
      if (c === 'echo') { p.out(`${a.join(' ')}\n`); p.exit(0); return; }
      if (c === 'cat') { p.out(p.stdin); p.exit(0); return; }
      if (c === 'false') { p.exit(1); return; }
      if (c === 'true') { p.exit(0); return; }
      p.err(`${c}: not found\n`);
      p.exit(127);
    } catch (e) { p.err(String(e)); p.exit(1); }
  }

  async terminate() {
    this.terminateCalls++;
    this.end('TERMINATION_REASON_USER_TERMINATED');
  }
  async state(): Promise<SandboxState> {
    if (this.api.stateFault) throw this.api.stateFault;
    return { running: this.running, reason: this.reason, exitCode: this.running ? null : 137 };
  }
  async tags() { return { ...this.spec.tags }; }
  async stats() { return { cost: '0.000123', costByResource: { CPU: '0.0001', Memory: '0.000023' } }; }
}

export class ModalStandIn implements ModalApi {
  readonly sandboxes: FakeSandbox[] = [];
  readonly handlers = new Map<string, Handler>();
  readonly images = new Set<string>(['im-StandInCpu0000000000', 'im-StandInGpu0000000000']);
  /** Thrown by create, one per call, in order, before a Sandbox is made. */
  createFaults: unknown[] = [];
  /** Thrown by every state() while set. */
  stateFault: Error | null = null;
  createCalls = 0;
  private n = 0;

  async appId(name: string) { return `ap-${name}`; }
  async checkImage(id: string) { if (!this.images.has(id)) throw new Error(`NotFoundError: Image ${id} not found`); }
  async create(spec: SandboxSpec) {
    this.createCalls++;
    if (this.createFaults.length) throw this.createFaults.shift();
    const sb = new FakeSandbox(this, JSON.parse(JSON.stringify(spec)), ++this.n);
    this.sandboxes.push(sb);
    return sb;
  }
  async *list(appId: string, tags: Record<string, string>) {
    for (const sb of this.sandboxes) {
      if (!sb.running || sb.spec.appId !== appId) continue;
      if (Object.entries(tags).every(([k, v]) => sb.spec.tags[k] === v)) yield sb;
    }
  }
  async fromId(id: string) {
    const sb = this.sandboxes.find((s) => s.id === id);
    if (!sb) throw new Error(`NotFoundError: ${id}`);
    return sb;
  }
  /** Adds a Sandbox as if another process had made it (for the sweep). */
  plant(tags: Record<string, string>, appId = 'ap-viralfarm-jobs') {
    const sb = new FakeSandbox(this, { appId, imageId: 'im-StandInCpu0000000000', cpu: 1, memoryMiB: 512, timeoutMs: 60_000, env: {}, command: [], tags, blockNetwork: true }, ++this.n);
    this.sandboxes.push(sb);
    return sb;
  }
  running() { return this.sandboxes.filter((s) => s.running); }
}

/** An error shaped like a gRPC UNAVAILABLE (transient). */
export const unavailable = () => Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });
