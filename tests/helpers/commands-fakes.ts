// A stand-in for lib/host's WorkerHost, for lib/commands' unit tests (tests/commands-units.spec.ts): each "container"
// is a folder on this machine, and a command is a JavaScript function the test gives (no shell runs). It keeps lib/host's
// contract where lib/commands relies on it: copyIn records what went in; copyOutTo writes the files that differ from
// what went in, names the ones gone, and refuses the whole copy if the folder holds a link; run with a time limit
// reports timedOut; destroy makes every later call throw `gone`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HostError, type ContainerLimits, type CopyOutToResult, type FileSet, type JobContainer, type RunOptions, type RunResult, type SavedFile,
  type StartOptions, type WorkerHost,
} from '../../lib/host';

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** What a test's command does to the folder: returns the exit code and output, or waits (a long command). */
export type FakeCommand = (dir: string, c: FolderContainer) => Promise<{ exitCode?: number; stdout?: string; stderr?: string }> | { exitCode?: number; stdout?: string; stderr?: string };

export class FolderContainer implements JobContainer {
  readonly workDir = '/app/job';
  readonly name: string;
  readonly manifest = new Map<string, string>();
  destroyed = false;
  copyIns: string[][] = [];
  commands: string[] = [];
  private killers = new Set<() => void>();
  constructor(readonly jobId: string, readonly dir: string, readonly limits: ContainerLimits, private readonly host: FolderHost) {
    this.name = `fake-${jobId}`;
  }
  private alive(what: string) { if (this.destroyed) throw new HostError('gone', `${what}: the fake container is gone`); }
  async copyIn(files: FileSet): Promise<void> {
    this.alive('copyIn');
    this.copyIns.push([...files.keys()].sort());
    if (this.host.failCopyIn?.(this, [...files.keys()])) throw new HostError('copy-in-failed', `copying ${files.size} files into ${this.workDir} failed: Cannot open: File exists`);
    for (const [n, b] of files) {
      if (this.host.refuseInCopy?.(n, b)) throw new HostError('secret-refused', `${n} holds a credential`);
    }
    for (const [n, b] of files) {
      const f = path.join(this.dir, ...n.split('/'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.rmSync(f, { force: true });
      fs.writeFileSync(f, b);
      this.manifest.set(n, sha(b));
    }
  }
  async run(argv: string[], opts: RunOptions): Promise<RunResult> {
    this.alive('run');
    const t0 = Date.now();
    if (argv[0] === 'sh' && argv[1] === '-c' && argv[2].startsWith('kill -9 -1')) {
      // our clean-up: links and special files removed, their names printed NUL-separated
      const removed: string[] = [];
      const walk = (rel: string) => {
        for (const e of fs.readdirSync(path.join(this.dir, rel), { withFileTypes: true })) {
          const n = rel ? `${rel}/${e.name}` : e.name;
          if (e.isSymbolicLink()) { fs.rmSync(path.join(this.dir, n)); removed.push(`./${n}`); } else if (e.isDirectory()) walk(n);
        }
      };
      walk('');
      return { exitCode: 0, stdout: removed.map((r) => `${r}\0`).join(''), stderr: '', timedOut: false, outputTruncated: false, durationMs: 1 };
    }
    if (argv[0] === 'rm') {
      for (const n of argv.slice(3)) fs.rmSync(path.join(this.dir, ...n.split('/')), { force: true });
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, outputTruncated: false, durationMs: 1 };
    }
    const command = argv[2];
    this.commands.push(command);
    const fn = this.host.commands.get(command);
    if (!fn) return { exitCode: 127, stdout: '', stderr: `fake: no such command ${command}`, timedOut: false, outputTruncated: false, durationMs: 1 };
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let gone: () => void = () => {};
    const killed = new Promise<'killed'>((r) => { gone = () => r('killed'); this.killers.add(gone); });
    const limit = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), opts.timeoutMs); });
    try {
      const r = await Promise.race([Promise.resolve(fn(this.dir, this)), limit, killed]);
      if (r === 'killed') throw new HostError('gone', 'run: the fake container was destroyed');
      if (r === 'timeout') { timedOut = true; return { exitCode: null, stdout: '', stderr: '', timedOut, outputTruncated: false, durationMs: Date.now() - t0 }; }
      const max = opts.maxOutputBytes ?? 16 * 1024 * 1024;
      const out = r.stdout ?? '', err = r.stderr ?? '';
      return { exitCode: r.exitCode ?? 0, stdout: out.slice(0, max), stderr: err.slice(0, max), timedOut, outputTruncated: out.length > max || err.length > max, durationMs: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
      this.killers.delete(gone);
    }
  }
  async copyOut(): Promise<never> { throw new Error('not used by lib/commands'); }
  async copyOutTo(dest: string): Promise<CopyOutToResult> {
    this.alive('copyOutTo');
    const changed = new Map<string, SavedFile>();
    const names = new Set<string>();
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(this.dir, rel), { withFileTypes: true })) {
        const n = rel ? `${rel}/${e.name}` : e.name;
        if (e.isSymbolicLink()) throw new HostError('copy-out-refused', `${n} is a link; nothing was copied out`);
        if (e.isDirectory()) { walk(n); continue; }
        const b = fs.readFileSync(path.join(this.dir, n));
        names.add(n);
        if (this.manifest.get(n) === sha(b)) continue;
        const to = path.join(dest, ...n.split('/'));
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, b);
        changed.set(n, { path: to, size: b.length, sha256: sha(b) });
      }
    };
    walk('');
    return { changed, deleted: [...this.manifest.keys()].filter((n) => !names.has(n)).sort(), skipped: [] };
  }
  async destroy(): Promise<void> {
    if (!this.destroyed) this.host.destroyedCount += 1;
    this.destroyed = true;
    for (const k of this.killers) k();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export class FolderHost implements WorkerHost {
  readonly kind = 'fake-folder';
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cmd-fake-'));
  readonly started: FolderContainer[] = [];
  readonly starts: StartOptions[] = [];
  destroyedCount = 0;
  commands = new Map<string, FakeCommand>();
  /** How long start takes, ms. */
  startMs = 0;
  /** A file copyIn's credential guard would refuse. */
  refuseInCopy?: (name: string, data: Buffer) => boolean;
  maxSeconds = 3600;
  /** A copy-in this returns true for fails as lib/host's does (`copy-in-failed`), nothing written. */
  failCopyIn?: (c: FolderContainer, names: string[]) => boolean;
  /** start fails with this (no image, Docker down): nothing is started. */
  failStart?: Error;
  async start(o: StartOptions): Promise<JobContainer> {
    this.starts.push(o);
    if (this.startMs) await new Promise((r) => setTimeout(r, this.startMs));
    if (this.failStart) throw this.failStart;
    const dir = fs.mkdtempSync(path.join(this.root, 'c-'));
    const c = new FolderContainer(o.jobId, dir, { cpus: 1, memoryMb: 256, pids: 64, workDiskMb: 64, workFiles: 1000, tmpDiskMb: 64, shmMb: 64, maxSeconds: this.maxSeconds }, this);
    this.started.push(c);
    return c;
  }
  live(): FolderContainer[] { return this.started.filter((c) => !c.destroyed); }
  cleanup() { fs.rmSync(this.root, { recursive: true, force: true }); }
}
