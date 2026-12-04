// A scripted stand-in for the agent (REQ-TECH-52): plays a list of rounds and a final outcome, for
// tests, with no provider call. It honours the ceilings the way a real runner must (REQ-TECH-53):
// it will not start a round that would pass the round ceiling, and no round can take the run's
// total past the token ceiling (a round that would is cut off at it and the run ends there).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import {
  assertValidCeilings,
  totalTokens,
  type AgentRunner,
  type RunEnd,
  type RunOutcome,
  type RunRequest,
  type TokenUsage,
  type UsageReport,
} from './runner';

export interface ScriptedRound {
  usage: Partial<TokenUsage>;
  /** Files written into the work folder when the round completes (paths relative to it). */
  writes?: Record<string, string>;
}

export interface Script {
  rounds: ScriptedRound[];
  /** What the run ends with once every round has been played. */
  outcome: Exclude<RunOutcome, { kind: 'ceiling_reached' }>;
}

export class ScriptedRunner implements AgentRunner {
  /** Every request this runner was given, for tests to inspect. */
  readonly requests: RunRequest[] = [];
  constructor(private readonly script: Script) {}

  async run(request: RunRequest): Promise<RunEnd> {
    this.requests.push(request);
    assertValidCeilings(request.ceilings);
    const { maxRounds, maxTokens } = request.ceilings;
    const usage: UsageReport = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rounds: 0 };
    const end = (outcome: RunOutcome): RunEnd => ({ outcome, usage: { ...usage } });

    for (const round of this.script.rounds) {
      if (totalTokens(usage) >= maxTokens) return end({ kind: 'ceiling_reached', ceiling: 'tokens' });
      if (usage.rounds >= maxRounds) return end({ kind: 'ceiling_reached', ceiling: 'rounds' });

      usage.rounds += 1;
      let left = maxTokens - totalTokens(usage);
      let cut = false;
      for (const k of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
        const want = round.usage[k] ?? 0;
        if (!Number.isSafeInteger(want) || want < 0) throw new RangeError(`scripted ${k} must be a whole, non-negative number`);
        const got = Math.min(want, left);
        if (got < want) cut = true;
        usage[k] += got;
        left -= got;
      }
      request.onUsage?.({ ...usage });
      if (cut) return end({ kind: 'ceiling_reached', ceiling: 'tokens' }); // the round was cut off: its files are not written

      for (const [rel, text] of Object.entries(round.writes ?? {})) {
        const root = resolve(request.workDir);
        const full = resolve(root, rel);
        if (full !== root && !full.startsWith(root + sep)) throw new Error(`scripted write outside the work folder: ${rel}`);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, text);
      }
    }
    return end(this.script.outcome);
  }
}
