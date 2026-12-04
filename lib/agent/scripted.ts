// A scripted stand-in for the agent (REQ-TECH-52): plays a list of rounds and a final outcome, for tests, with no
// provider call. It is held to what a real runner must do (REQ-TECH-53): every model call it plays goes through
// ./budget.ts's gate with a scripted client, so the prompt is counted before the call is "sent", a prompt that does
// not fit what is left is never sent (a provider bills a whole prompt or none: N15 of the phase-2 verification),
// the output is cut at the limit the gate gave, and the usage is recorded per call, every kind apart. It honours
// the abort signal, the control plane's beforePaidCall, the tools it is given and the resume state.
import { gatedModelCall, RunBudget, callsCostMicros, type ModelClient, type ModelReply } from './budget';
import { loadAgentConfig, pricingForStage } from './ceilings';
import type { ModelCallRequest, SentModelCall } from './request';
import {
  type AgentRunner, type CallUsage, type ResumeState, type RunEnd, type RunOutcome, type RunRequest, type TokenUsage,
} from './runner';
import { localFolderTools, type AgentTools, type ToolRunResult } from './tools';

/** One model call of a round: the prompt as the provider will bill it, and what the model would write. */
export interface ScriptedCall extends Partial<CallUsage> {
  /** Old name: 5-minute cache writes. */
  cacheWriteTokens?: number;
  /** How long the call takes, in ms (to test a stop in the middle of one). */
  delayMs?: number;
}

export interface ScriptedRound {
  /** The round's one model call (the form scripts used before `calls`); `cacheWriteTokens` are 5-minute writes. */
  usage?: Partial<TokenUsage> & Partial<CallUsage>;
  /** The round's model calls, in order (after `usage`'s, if both are given). */
  calls?: ScriptedCall[];
  /** Files written into the work folder through the tools when the round's calls are done (names relative to it). */
  writes?: Record<string, string>;
  /** Commands run in the work folder through the tools, after the writes. */
  commands?: { argv: string[]; timeoutMs?: number }[];
}

export interface Script {
  rounds: ScriptedRound[];
  /** What the run ends with once every round has been played. */
  outcome: Exclude<RunOutcome, { kind: 'ceiling_reached' }>;
}

export interface ScriptedOptions {
  /**
   * The counting call. Given the request and the prompt's true size (what the provider will bill); returns the
   * count. Default: the true size. A test can supply one that errs, to see the gate catch it.
   */
  countTokens?: (request: ModelCallRequest, trueSize: number) => number | Promise<number>;
}

const RESUME_KIND = 'scripted';
const KINDS = ['inputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'outputTokens'] as const;

function callOf(c: ScriptedCall): { prompt: Omit<CallUsage, 'outputTokens'>; want: number; delayMs: number } {
  const n = (k: string, v: number | undefined) => {
    const x = v ?? 0;
    if (!Number.isSafeInteger(x) || x < 0) throw new RangeError(`scripted ${k} must be a whole, non-negative number`);
    return x;
  };
  for (const k of KINDS) n(k, c[k]);
  return {
    prompt: {
      inputTokens: n('inputTokens', c.inputTokens),
      cacheReadTokens: n('cacheReadTokens', c.cacheReadTokens),
      cacheWrite5mTokens: n('cacheWrite5mTokens', c.cacheWrite5mTokens) + n('cacheWriteTokens', c.cacheWriteTokens),
      cacheWrite1hTokens: n('cacheWrite1hTokens', c.cacheWrite1hTokens),
    },
    want: n('outputTokens', c.outputTokens),
    delayMs: n('delayMs', c.delayMs),
  };
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new Error('aborted'));
  const t = setTimeout(() => { signal.removeEventListener('abort', on); resolve(); }, ms);
  const on = () => { clearTimeout(t); reject(new Error('aborted')); };
  signal.addEventListener('abort', on, { once: true });
});

export class ScriptedRunner implements AgentRunner {
  /** Every request this runner was given, for tests to inspect. */
  readonly requests: RunRequest[] = [];
  /** Every request it sent through the gate, with the output limit the gate gave it. */
  readonly sent: SentModelCall[] = [];
  /** Every command it ran through its tools, with the result. */
  readonly commands: { argv: string[]; timeoutMs: number; result?: ToolRunResult; error?: string }[] = [];
  constructor(private readonly script: Script, private readonly options: ScriptedOptions = {}) {}

  async run(request: RunRequest): Promise<RunEnd> {
    this.requests.push(request);
    if (request.inputs && request.inputs.stage !== request.stage) throw new Error(`inputs for the ${request.inputs.stage} stage given to a ${request.stage} run`);
    const pricing = request.pricing ?? pricingForStage(request.stage, loadAgentConfig({}), request.ceilings);
    const budget = new RunBudget({
      stage: request.stage, ceilings: request.ceilings, pricing, reservationMicros: request.reservationMicros,
      beforePaidCall: request.beforePaidCall, signal: request.signal, onCall: request.onCall,
    });
    const tools: AgentTools = request.tools ?? localFolderTools(request.workDir, { signal: request.signal });
    const start = request.resume?.runner === RESUME_KIND ? Number((request.resume.data as { roundsPlayed?: number })?.roundsPlayed ?? 0) : 0;
    let played = start;
    const end = (outcome: RunOutcome): RunEnd => ({
      outcome, usage: { ...budget.usage }, calls: [...budget.calls], costMicros: callsCostMicros(budget.calls),
      resume: { runner: RESUME_KIND, version: 1, data: { roundsPlayed: played } } satisfies ResumeState,
    });

    let current: { prompt: Omit<CallUsage, 'outputTokens'>; want: number; delayMs: number } | null = null;
    const client: ModelClient = {
      countTokens: async (req) => {
        const c = current!;
        const size = c.prompt.inputTokens + c.prompt.cacheReadTokens + c.prompt.cacheWrite5mTokens + c.prompt.cacheWrite1hTokens;
        return this.options.countTokens ? this.options.countTokens(req, size) : size;
      },
      send: async (call, signal): Promise<ModelReply> => {
        this.sent.push(call);
        const c = current!;
        if (c.delayMs) await sleep(c.delayMs, signal);
        const out = Math.min(c.want, call.maxOutputTokens);
        return {
          content: [{ type: 'text', text: 'scripted' }],
          stopReason: c.want > call.maxOutputTokens ? 'max_tokens' : 'end_turn',
          usage: { ...c.prompt, outputTokens: out },
        };
      },
    };
    const guideText = request.guide.kind === 'text' ? request.guide.text : `(the guide at ${request.guide.path})`;

    for (let i = start; i < this.script.rounds.length; i++) {
      const round = this.script.rounds[i];
      const stop = budget.aborted() ?? budget.beginRound();
      if (stop) return end(stop);

      const calls: ScriptedCall[] = [...(round.usage ? [round.usage as ScriptedCall] : []), ...(round.calls ?? [])];
      for (const [j, c] of calls.entries()) {
        current = callOf(c);
        const req: ModelCallRequest = {
          model: pricing.apiModel, system: guideText,
          messages: [{ role: 'user', content: [{ type: 'text', text: `scripted round ${i + 1}, call ${j + 1}` }] }], tools: [],
        };
        const r = await gatedModelCall(budget, client, req);
        if (!r.ok) return end(r.outcome);
        // cut off by the token ceiling or the reservation (not by the model's own per-call limit): the round is
        // unfinished, its files are not written, and the run ends at the ceiling
        const perCall = pricing.maxOutputTokensPerCall;
        if (r.reply.stopReason === 'max_tokens' && (perCall === null || r.record.maxOutputTokens < perCall)) {
          request.onUsage?.({ ...budget.usage });
          return end({ kind: 'ceiling_reached', ceiling: 'tokens' });
        }
      }
      budget.endRound();
      request.onUsage?.({ ...budget.usage });

      for (const [name, text] of Object.entries(round.writes ?? {})) {
        const stopped = budget.aborted();
        if (stopped) return end(stopped);
        await tools.writeFile(name, text);
      }
      for (const cmd of round.commands ?? []) {
        const stopped = budget.aborted();
        if (stopped) return end(stopped);
        const rec: (typeof this.commands)[number] = { argv: cmd.argv, timeoutMs: cmd.timeoutMs ?? 60_000 };
        this.commands.push(rec);
        try {
          rec.result = await tools.run(cmd.argv, { timeoutMs: rec.timeoutMs });
        } catch (e) {
          rec.error = e instanceof Error ? e.message : String(e);
          return end(budget.aborted() ?? { kind: 'failure', cause: 'error', message: `a tool command failed: ${rec.error}` });
        }
      }
      played = i + 1;
    }
    return end(budget.aborted() ?? this.script.outcome);
  }
}
