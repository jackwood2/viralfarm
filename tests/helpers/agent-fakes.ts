// Fakes for the agent runner's tests (tests/req-tech-52, 53): tools that record what a run did, and a JobContainer
// that keeps its work folder in memory (for lib/agent's container adapter, with no Docker). Nothing here calls a
// provider or starts a container.
import type { AgentTools, CallUsage, ModelCallRequest, ModelClient, ModelReply, SentModelCall, ToolRunResult } from '../../lib/agent';
import type { CopyOutResult, FileSet, JobContainer, RunOptions, RunResult } from '../../lib/host';

/** A prompt split by kind; `P(1000)` is 1,000 plain input tokens. */
export const P = (inputTokens: number, extra: Partial<Omit<CallUsage, 'outputTokens'>> = {}): Omit<CallUsage, 'outputTokens'> =>
  ({ inputTokens, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, ...extra });

/** A request with one text block. */
export const textRequest = (model: string): ModelCallRequest => ({ model, system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], tools: [] });

/**
 * A model client for the gate's tests. The prompt is `prompt`; `count` turns the true size into the count (default:
 * exact); the model writes `want` output tokens, capped at the limit it was given. `usage` replaces the reported usage
 * (to send nulls or junk); `sendError` makes the send throw; `delayMs` holds the send (honouring the signal);
 * `requestId` is the provider's id on the reply.
 */
export function fakeModelClient(o: {
  prompt: Omit<CallUsage, 'outputTokens'>; count?: (truth: number) => number | Promise<number>; countError?: Error; want?: number;
  delayMs?: number; sendError?: Error; usage?: unknown; requestId?: string;
}): ModelClient & { sent: SentModelCall[]; counted: ModelCallRequest[] } {
  const sent: SentModelCall[] = [];
  const counted: ModelCallRequest[] = [];
  const truth = o.prompt.inputTokens + o.prompt.cacheReadTokens + o.prompt.cacheWrite5mTokens + o.prompt.cacheWrite1hTokens;
  return {
    sent, counted,
    async countTokens(req) {
      counted.push(req);
      if (o.countError) throw o.countError;
      return o.count ? o.count(truth) : truth;
    },
    async send(call, signal) {
      sent.push(call);
      if (o.delayMs) await new Promise<void>((res, rej) => { const t = setTimeout(res, o.delayMs); signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }); });
      if (o.sendError) throw o.sendError;
      const out = Math.min(o.want ?? call.maxOutputTokens, call.maxOutputTokens);
      return {
        content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn',
        usage: ('usage' in o ? o.usage : { ...o.prompt, outputTokens: out }) as ModelReply['usage'],
        ...(o.requestId ? { requestId: o.requestId } : {}),
      };
    },
  };
}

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
