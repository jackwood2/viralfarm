// REQ-TECH-52: the scripted stand-in satisfies the runner interface: it reports usage, and can end
// in each of result, failure, refusal and ceiling_reached.
import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedRunner, type AgentRunner, type RunRequest, type UsageReport } from '../lib/agent';

const base = (workDir: string, over: Partial<RunRequest> = {}): RunRequest => ({
  stage: 'scene_code',
  workDir,
  guide: { kind: 'text', text: 'the style guide' },
  ceilings: { maxRounds: 5, maxTokens: 100_000 },
  ...over,
});

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const round = { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 300 } };

describe('REQ-TECH-52 the runner interface and its scripted stand-in', () => {
  it('is usable as an AgentRunner', () => {
    const r: AgentRunner = new ScriptedRunner({ rounds: [], outcome: { kind: 'result', output: 'x' } });
    expect(typeof r.run).toBe('function');
  });

  it('reports cumulative usage after every round, including the split and the round count', () =>
    withDir(async (dir) => {
      const seen: UsageReport[] = [];
      const runner = new ScriptedRunner({ rounds: [round, round], outcome: { kind: 'result', output: 'done' } });
      const end = await runner.run(base(dir, { onUsage: (u) => seen.push(u) }));
      expect(seen).toEqual([
        { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 300, rounds: 1 },
        { inputTokens: 2000, outputTokens: 400, cacheReadTokens: 10000, cacheWriteTokens: 600, rounds: 2 },
      ]);
      expect(end.usage).toEqual(seen[1]);
    }));

  it('ends in a result', () =>
    withDir(async (dir) => {
      const end = await new ScriptedRunner({ rounds: [round], outcome: { kind: 'result', output: '[]' } }).run(base(dir));
      expect(end.outcome).toEqual({ kind: 'result', output: '[]' });
    }));

  it('ends in a failure', () =>
    withDir(async (dir) => {
      const end = await new ScriptedRunner({ rounds: [round], outcome: { kind: 'failure', message: 'tool crashed' } }).run(base(dir));
      expect(end.outcome).toEqual({ kind: 'failure', message: 'tool crashed' });
    }));

  it('ends in a refusal with its reason, even with no round played', () =>
    withDir(async (dir) => {
      const end = await new ScriptedRunner({ rounds: [], outcome: { kind: 'refusal', reason: 'not something we make' } }).run(base(dir));
      expect(end.outcome).toEqual({ kind: 'refusal', reason: 'not something we make' });
      expect(end.usage.rounds).toBe(0);
    }));

  it('ends in ceiling_reached, saying which ceiling: rounds', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({ rounds: [round, round, round], outcome: { kind: 'result', output: 'x' } });
      const end = await runner.run(base(dir, { ceilings: { maxRounds: 2, maxTokens: 100_000 } }));
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'rounds' });
      expect(end.usage.rounds).toBe(2);
    }));

  it('ends in ceiling_reached, saying which ceiling: tokens', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({ rounds: [round, round, round], outcome: { kind: 'result', output: 'x' } });
      const end = await runner.run(base(dir, { ceilings: { maxRounds: 10, maxTokens: 10_000 } }));
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
    }));

  it('writes a round\'s files into the work folder, and only there', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({
        rounds: [{ ...round, writes: { 'scene.js': 'draw()', 'notes/a.txt': 'hi' } }],
        outcome: { kind: 'result', output: 'ok' },
      });
      await runner.run(base(dir));
      expect(await readFile(join(dir, 'scene.js'), 'utf8')).toBe('draw()');
      expect(await readFile(join(dir, 'notes', 'a.txt'), 'utf8')).toBe('hi');
      const escape = new ScriptedRunner({ rounds: [{ ...round, writes: { '../outside.txt': 'x' } }], outcome: { kind: 'result', output: '' } });
      await expect(escape.run(base(dir))).rejects.toThrow(/outside the work folder/);
    }));

  it('is handed the stage, folder, guide and ceilings it was given', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({ rounds: [], outcome: { kind: 'result', output: '' } });
      const req = base(dir, { stage: 'check', guide: { kind: 'path', path: 'guide.md' } });
      await runner.run(req);
      expect(runner.requests[0]).toMatchObject({ stage: 'check', guide: { kind: 'path', path: 'guide.md' }, ceilings: { maxRounds: 5, maxTokens: 100_000 } });
    }));

  it('rejects ceilings that are not whole numbers of at least 1', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({ rounds: [], outcome: { kind: 'result', output: '' } });
      await expect(runner.run(base(dir, { ceilings: { maxRounds: 0, maxTokens: 10 } }))).rejects.toThrow(RangeError);
      await expect(runner.run(base(dir, { ceilings: { maxRounds: 1, maxTokens: 1.5 } }))).rejects.toThrow(RangeError);
    }));
});
