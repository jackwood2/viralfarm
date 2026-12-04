// How a run acts in the job's work folder (REQ-TECH-14, 52; DECISIONS-PENDING 39). The agent's loop runs on the
// control plane; its tools act in the job's no-network container, which the control plane drives. A runner is
// given an `AgentTools` and never a container or a path of its own:
//   containerTools   the real one: lib/host's JobContainer (run a command with a time limit, read, write)
//   localFolderTools a local folder, for tests and for stages that have no container (commands refused)
//   mirroredTools    files kept in a local folder and copied into the container, commands run in the container
import fs from 'node:fs';
import path from 'node:path';
import type { JobContainer } from '../host';

export interface ToolRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
}

export interface AgentTools {
  /** The work folder as these tools see it (for messages to the model). */
  readonly workDir: string;
  /** Runs a command (argv, no shell) in the work folder. `timeoutMs` is required and clamped to the tools' maximum. */
  run(argv: string[], opts: { timeoutMs: number; stdin?: string }): Promise<ToolRunResult>;
  /** Reads a file of the work folder, by a name relative to it. */
  readFile(name: string): Promise<Buffer>;
  /** Writes a file of the work folder, by a name relative to it. */
  writeFile(name: string, data: Buffer | string): Promise<void>;
}

/** A name relative to the work folder: not absolute, no `..` part, no NUL, no backslash. Throws otherwise. */
export function checkToolPath(name: string): string {
  const n = typeof name === 'string' ? name.replace(/^(\.\/)+/, '') : '';
  const bad = typeof name !== 'string' || n === '' ? 'is empty'
    : n.startsWith('/') ? 'is absolute'
    : n.includes('\0') ? 'holds a NUL'
    : n.includes('\\') ? 'holds a backslash'
    : n.split('/').some((p) => p === '..') ? 'has a ".." part'
    : null;
  if (bad) throw new Error(`"${String(name)}" ${bad}: a tool may not reach outside the work folder`);
  return n;
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(`the run was stopped: ${String(signal.reason ?? 'aborted')}`);
}

/**
 * Files in a local folder. `run` is refused unless one is given (a stage with no container cannot run commands;
 * running the agent's commands on the control plane's own machine is exactly what decision 39 forbids).
 */
export function localFolderTools(dir: string, opts: { run?: AgentTools['run']; signal?: AbortSignal } = {}): AgentTools {
  const root = path.resolve(dir);
  const inside = (name: string): string => {
    const full = path.resolve(root, checkToolPath(name));
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`"${name}" is outside the work folder`);
    return full;
  };
  const realInside = (p: string) => {
    const real = fs.realpathSync(p), rroot = fs.realpathSync(root);
    if (real !== rroot && !real.startsWith(rroot + path.sep)) throw new Error(`"${p}" leads outside the work folder`);
  };
  return {
    workDir: root,
    async run(argv, o) {
      aborted(opts.signal);
      if (!opts.run) throw new Error('this stage has no job container: the agent cannot run commands here');
      return opts.run(argv, o);
    },
    async readFile(name) {
      aborted(opts.signal);
      const full = inside(name);
      realInside(full);
      return fs.readFileSync(full);
    },
    async writeFile(name, data) {
      aborted(opts.signal);
      const full = inside(name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      realInside(path.dirname(full));
      if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) throw new Error(`"${name}" is a link: not written`);
      fs.writeFileSync(full, data);
    },
  };
}

// Reads one file of the work folder and prints it as base64 (the host hands back stdout as text).
const READ_SCRIPT = 'process.stdout.write(require("fs").readFileSync(process.argv[1]).toString("base64"))';

/**
 * The real tools: lib/host's JobContainer. Every command gets a time limit, at most `maxTimeoutMs`; when it passes,
 * the host kills every process the job started (lib/host guarantee 8). When `signal` fires, a call in progress
 * returns at once with an error (the pipeline destroys the container on the same signal, which kills the command).
 */
export function containerTools(c: JobContainer, opts: { maxTimeoutMs: number; signal?: AbortSignal; maxReadBytes?: number }): AgentTools {
  if (!Number.isSafeInteger(opts.maxTimeoutMs) || opts.maxTimeoutMs < 1) throw new RangeError('maxTimeoutMs must be a whole number of at least 1');
  const race = <T>(p: Promise<T>): Promise<T> => {
    const s = opts.signal;
    if (!s) return p;
    aborted(s);
    return new Promise<T>((resolve, reject) => {
      const on = () => reject(new Error(`the run was stopped: ${String(s.reason ?? 'aborted')}`));
      s.addEventListener('abort', on, { once: true });
      p.then((v) => { s.removeEventListener('abort', on); resolve(v); }, (e) => { s.removeEventListener('abort', on); reject(e); });
    });
  };
  const limit = (ms: number) => {
    if (!Number.isFinite(ms) || ms <= 0) throw new RangeError('a tool command needs a time limit');
    return Math.min(Math.floor(ms), opts.maxTimeoutMs);
  };
  return {
    workDir: c.workDir,
    async run(argv, o) {
      const r = await race(c.run(argv, { timeoutMs: limit(o.timeoutMs), cwd: c.workDir, ...(o.stdin !== undefined ? { stdin: o.stdin } : {}) }));
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, outputTruncated: r.outputTruncated, durationMs: r.durationMs };
    },
    async readFile(name) {
      const n = checkToolPath(name);
      const max = opts.maxReadBytes ?? 16 * 1024 * 1024;
      const r = await race(c.run(['node', '-e', READ_SCRIPT, n], { timeoutMs: opts.maxTimeoutMs, cwd: c.workDir, maxOutputBytes: Math.ceil((max * 4) / 3) + 4 }));
      if (r.exitCode !== 0 || r.timedOut) throw new Error(`could not read "${n}": ${r.stderr.trim().split('\n').pop() ?? ''}`);
      if (r.outputTruncated) throw new Error(`"${n}" is larger than ${max} bytes`);
      return Buffer.from(r.stdout, 'base64');
    },
    async writeFile(name, data) {
      const n = checkToolPath(name);
      await race(c.copyIn(new Map([[n, Buffer.isBuffer(data) ? data : Buffer.from(data)]])));
    },
  };
}

/**
 * The container is the work folder (commands run and files are read there); every file the agent writes is also
 * kept in `local`, which is what the control plane reads back afterwards. A file a command makes in the container
 * is not copied back by this; the caller copies out what it needs.
 */
export function mirroredTools(local: AgentTools, container: AgentTools): AgentTools {
  return {
    workDir: container.workDir,
    run: (argv, o) => container.run(argv, o),
    readFile: (name) => container.readFile(name),
    async writeFile(name, data) {
      await local.writeFile(name, data);
      await container.writeFile(name, data);
    },
  };
}
