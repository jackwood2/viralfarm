// Fakes for the agent runner's tests (tests/req-tech-52, 53): tools that record what a run did, and a JobContainer
// that keeps its work folder in memory (for lib/agent's container adapter, with no Docker). Nothing here calls a
// provider or starts a container.
import type { AgentTools, ToolRunResult } from '../../lib/agent';
import type { CopyOutResult, FileSet, JobContainer, RunOptions, RunResult } from '../../lib/host';

/** Tools over an in-memory folder; every action is recorded. `run` answers with `answer` (default: exit 0). */
export function recordingTools(answer: (argv: string[]) => Partial<ToolRunResult> = () => ({})) {
  const files = new Map<string, Buffer>();
  const log: { op: 'run' | 'read' | 'write'; name?: string; argv?: string[]; timeoutMs?: number }[] = [];
  const tools: AgentTools = {
    workDir: '/work',
    async run(argv, o) {
      log.push({ op: 'run', argv, timeoutMs: o.timeoutMs });
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, outputTruncated: false, durationMs: 1, ...answer(argv) };
    },
    async readFile(name) {
      log.push({ op: 'read', name });
      const b = files.get(name);
      if (!b) throw new Error(`no file ${name}`);
      return b;
    },
    async writeFile(name, data) {
      log.push({ op: 'write', name });
      files.set(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
  };
  return { tools, files, log };
}

/** A JobContainer whose work folder is a Map; `run` understands only lib/agent's read script and `sleep`. */
export function memoryContainer() {
  const files: FileSet = new Map();
  const runs: { argv: string[]; opts: RunOptions }[] = [];
  let destroyed = false;
  // built loosely and cast: lib/host's JobContainer is gaining members while this is written, and only copyIn and
  // run are used by lib/agent's adapter
  const c = {
    jobId: 'job-1', name: 'vf-test-memory', workDir: '/app/work',
    limits: { cpus: 1, memoryMb: 512, pids: 64, workDiskMb: 64, workFiles: 1000, tmpDiskMb: 64, shmMb: 64, maxSeconds: 60 },
    async copyIn(f: FileSet) {
      if (destroyed) throw new Error('gone');
      for (const [k, v] of f) files.set(k, v);
    },
    async run(argv: string[], opts: RunOptions): Promise<RunResult> {
      runs.push({ argv, opts });
      if (argv[0] === 'node' && argv[1] === '-e') {
        const b = files.get(argv[3]);
        return b
          ? { exitCode: 0, stdout: b.toString('base64'), stderr: '', timedOut: false, outputTruncated: false, durationMs: 1 }
          : { exitCode: 1, stdout: '', stderr: `ENOENT: ${argv[3]}`, timedOut: false, outputTruncated: false, durationMs: 1 };
      }
      if (argv[0] === 'sleep') await new Promise((r) => setTimeout(r, Number(argv[1]) * 1000));
      return { exitCode: 0, stdout: 'ran', stderr: '', timedOut: false, outputTruncated: false, durationMs: 1 };
    },
    async copyOut(): Promise<CopyOutResult> {
      return { changed: new Map(files), deleted: [] };
    },
    async copyOutTo(): Promise<never> {
      throw new Error('not used by the agent adapter');
    },
    async destroy() {
      destroyed = true;
    },
  } as unknown as JobContainer;
  return { c, files, runs };
}
