// REQ-TECH-52: the scripted stand-in satisfies the runner interface: it reports usage, and can end
// in each of result, failure, refusal and ceiling_reached.
//
// The first block is the first Implementer's, unchanged. The second asserts what a real runner needs from the
// interface under DECISIONS-PENDING 39 (phase-2 verification, "Is the runner interface enough"): per-call usage
// with both cache-write durations apart, a stop by signal, tools that act in the job's container (a fake here, and
// lib/agent's adapter over lib/host's JobContainer), typed stage inputs, the model and tier, resume state, the
// control plane's check before every paid call, and a request shape that cannot ask for anything unbounded.
// What the row also names and no test here can show: the real Claude runner (BUILD-PLAN task 16) is not built.
import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RunBudget, ScriptedRunner, assertBoundableRequest, containerTools, gatedModelCall, loadAgentConfig, localFolderTools, mirroredTools, pricingForStage,
  type AgentRunner, type CallRecord, type PaidCallIntent, type RunRequest, type Script, type UsageReport,
} from '../lib/agent';
import { P, fakeModelClient, memoryContainer, recordingTools } from './helpers/agent-fakes';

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
      // a name outside the work folder is refused; the run ends in a failure (phase-3 P4: reported, not thrown)
      const escape = new ScriptedRunner({ rounds: [{ ...round, writes: { '../outside.txt': 'x' } }], outcome: { kind: 'result', output: '' } });
      const end = await escape.run(base(dir));
      expect(end.outcome).toMatchObject({ kind: 'failure', cause: 'error', message: expect.stringMatching(/outside the work folder/) });
      expect(end.calls).toHaveLength(1); // the round's call was made and is still reported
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

describe('REQ-TECH-52 what a real runner is given and must report', () => {
  const sonnet = pricingForStage('scene_code', loadAgentConfig({}));

  it('reports every provider call apart: the prompt counted before sending, the output limit given, every token kind (both cache-write durations), no non-token cost, and the exact cost', () =>
    withDir(async (dir) => {
      const seen: CallRecord[] = [];
      const runner = new ScriptedRunner({
        rounds: [{ calls: [
          { inputTokens: 100, cacheReadTokens: 2_000, cacheWrite5mTokens: 300, cacheWrite1hTokens: 400, outputTokens: 50 },
          { inputTokens: 10, cacheReadTokens: 2_700, outputTokens: 5 },
        ] }],
        outcome: { kind: 'result', output: 'ok' },
      });
      const end = await runner.run(base(dir, { onCall: (c) => seen.push(c), pricing: sonnet }));
      expect(end.calls).toEqual(seen);
      expect(seen.map((c) => [c.round, c.model, c.promptTokens, c.priceKey])).toEqual([[1, 'claude-sonnet-5-5', 2_800, 'claude-sonnet-5-5'], [1, 'claude-sonnet-5-5', 2_710, 'claude-sonnet-5-5']]);
      expect(seen[0].usage).toEqual({ inputTokens: 100, cacheReadTokens: 2_000, cacheWrite5mTokens: 300, cacheWrite1hTokens: 400, outputTokens: 50 });
      expect(seen.every((c) => c.nonTokenCosts.length === 0)).toBe(true);
      // Sonnet 5.5 (evidence 1.1): $2 in, $0.10 read, $2.50 5m write, $4 1h write, $10 out, in 10^-12 dollars
      expect(seen[0].exactCost).toBe(String(100 * 2_000_000 + 2_000 * 100_000 + 300 * 2_500_000 + 400 * 4_000_000 + 50 * 10_000_000));
      expect(end.costMicros).toBe(Math.ceil((Number(seen[0].exactCost) + Number(seen[1].exactCost)) / 1e6));
      // the limit given: what is left of the 100,000-token ceiling after the prompt
      expect(runner.sent.map((c) => c.maxOutputTokens)).toEqual([100_000 - 2_800, 100_000 - 2_850 - 2_710]);
      // the cumulative report keeps its old shape: the two durations added together
      expect(end.usage).toEqual({ inputTokens: 110, outputTokens: 55, cacheReadTokens: 4_700, cacheWriteTokens: 700, rounds: 1 });
    }));

  it('stops promptly when its signal fires: in the middle of a call it returns at once, ends as an aborted failure, and reports the usage so far and the call in flight at its worst case', () =>
    withDir(async (dir) => {
      const ac = new AbortController();
      const runner = new ScriptedRunner({
        rounds: [{ usage: { inputTokens: 1_000, outputTokens: 100 } }, { calls: [{ inputTokens: 2_000, outputTokens: 100, delayMs: 30_000 }] }, { usage: { outputTokens: 1 } }],
        outcome: { kind: 'result', output: 'never' },
      });
      const t0 = Date.now();
      setTimeout(() => ac.abort('the claim was lost'), 50);
      const end = await runner.run(base(dir, { signal: ac.signal, pricing: sonnet }));
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(end.outcome).toMatchObject({ kind: 'failure', cause: 'aborted' });
      expect(end.outcome.kind === 'failure' && end.outcome.message).toMatch(/the claim was lost/);
      expect(end.usage).toMatchObject({ inputTokens: 1_000, outputTokens: 100, rounds: 2 });
      expect(end.calls).toHaveLength(2);
      const inFlight = end.calls![1];
      expect(inFlight.usage).toBeNull();
      expect(inFlight.costMicros).toBe(inFlight.worstCaseMicros);
      expect(runner.sent).toHaveLength(2);
      // a signal already fired: nothing is sent at all
      const ac2 = new AbortController();
      ac2.abort('discarded');
      const r2 = new ScriptedRunner({ rounds: [{ usage: { outputTokens: 1 } }], outcome: { kind: 'result', output: '' } });
      const end2 = await r2.run(base(dir, { signal: ac2.signal }));
      expect(end2.outcome).toMatchObject({ kind: 'failure', cause: 'aborted' });
      expect(r2.sent).toHaveLength(0);
      expect(end2.usage.rounds).toBe(0);
    }));

  it('acts in the work folder only through the tools it is given: writes and commands, each command with a time limit', () =>
    withDir(async (dir) => {
      const fake = recordingTools((argv) => ({ stdout: argv.join(' ') }));
      const runner = new ScriptedRunner({
        rounds: [{ usage: { inputTokens: 10, outputTokens: 10 }, writes: { 'film.js': 'draw()' }, commands: [{ argv: ['node', 'film.js'], timeoutMs: 5_000 }] }],
        outcome: { kind: 'result', output: 'ok' },
      });
      const end = await runner.run(base(dir, { tools: fake.tools }));
      expect(end.outcome.kind).toBe('result');
      expect(fake.log).toEqual([{ op: 'write', name: 'film.js' }, { op: 'run', argv: ['node', 'film.js'], timeoutMs: 5_000 }]);
      expect(fake.files.get('film.js')!.toString()).toBe('draw()');
      expect(runner.commands[0].result!.stdout).toBe('node film.js');
      // nothing landed in the local folder
      await expect(readFile(join(dir, 'film.js'))).rejects.toThrow();
      // with no tools, a command cannot run (no container): a failure, not a command on the control plane
      const noTools = await new ScriptedRunner({ rounds: [{ commands: [{ argv: ['ls'] }] }], outcome: { kind: 'result', output: '' } }).run(base(dir));
      expect(noTools.outcome).toMatchObject({ kind: 'failure', cause: 'error' });
      expect(noTools.outcome.kind === 'failure' && noTools.outcome.message).toMatch(/no job container/);
    }));

  it('the container adapter over lib/host\'s JobContainer: commands clamped to the time limit in the work folder, files written by copy-in and read back, no name outside the work folder, a stop returns at once', async () => {
    const m = memoryContainer();
    const ac = new AbortController();
    const tools = containerTools(m.c, { maxTimeoutMs: 1_000, signal: ac.signal });
    expect(tools.workDir).toBe('/app/work');
    await tools.writeFile('scene/film.js', 'draw()');
    expect(m.files.get('scene/film.js')!.toString()).toBe('draw()');
    expect((await tools.readFile('scene/film.js')).toString()).toBe('draw()');
    await expect(tools.readFile('missing.js')).rejects.toThrow(/could not read/);
    const r = await tools.run(['ls'], { timeoutMs: 60_000 });
    expect(r.stdout).toBe('ran');
    expect(m.runs.at(-1)!.opts).toMatchObject({ timeoutMs: 1_000, cwd: '/app/work' });       // clamped
    await expect(tools.run(['ls'], { timeoutMs: 0 })).rejects.toThrow(/time limit/);
    for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'a\\b', '']) {
      await expect(tools.writeFile(bad, 'x'), bad).rejects.toThrow(/outside the work folder/);
      await expect(tools.readFile(bad), bad).rejects.toThrow(/outside the work folder/);
    }
    const t0 = Date.now();
    const slow = tools.run(['sleep', '5'], { timeoutMs: 900 });
    setTimeout(() => ac.abort('lost'), 20);
    await expect(slow).rejects.toThrow(/stopped: lost/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    // mirrored: written to both, read from the container, commands in the container
    const local = await mkdtemp(join(tmpdir(), 'vf-agent-mirror-'));
    try {
      const m2 = memoryContainer();
      const both = mirroredTools(localFolderTools(local), containerTools(m2.c, { maxTimeoutMs: 1_000 }));
      await both.writeFile('a.txt', 'A');
      expect((await readFile(join(local, 'a.txt'))).toString()).toBe('A');
      expect(m2.files.get('a.txt')!.toString()).toBe('A');
      m2.files.set('made-by-a-command.txt', Buffer.from('C'));
      expect((await both.readFile('made-by-a-command.txt')).toString()).toBe('C');
      await both.run(['ls'], { timeoutMs: 10 });
      expect(m2.runs.at(-1)!.argv).toEqual(['ls']);
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  });

  it('is given the stage\'s inputs as typed data, the model and its tier; inputs for another stage are refused', () =>
    withDir(async (dir) => {
      const runner = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 5, outputTokens: 5 } }], outcome: { kind: 'result', output: '' } });
      const timeline = [{ type: 'hook' as const, text: 'h', seconds: 1 }, { type: 'body' as const, text: 'b', seconds: 1 }, { type: 'cta' as const, text: 'c', seconds: 1 }];
      const haiku = pricingForStage('check', loadAgentConfig({ AGENT_MODEL: 'claude-haiku-5-5' }), { maxRounds: 5, maxTokens: 100_000 });
      await runner.run(base(dir, { stage: 'check', inputs: { stage: 'check', timeline, failures: [{ check: 'hook_text', message: 'no text' }] }, pricing: haiku }));
      expect(runner.requests[0].inputs).toEqual({ stage: 'check', timeline, failures: [{ check: 'hook_text', message: 'no text' }] });
      expect(runner.sent[0].model).toBe('claude-haiku-5-5');
      expect(haiku.reachableTiers).toEqual(['claude-haiku-5-5']);
      await expect(runner.run(base(dir, { stage: 'check', inputs: { stage: 'screen', idea: 'x' } }))).rejects.toThrow(/inputs for the screen stage/);
    }));

  it('returns state to resume from, and given it back on the next attempt does not redo the rounds already played', () =>
    withDir(async (dir) => {
      const script: Script = { rounds: [{ usage: { outputTokens: 10 }, writes: { 'one.txt': '1' } }, { usage: { outputTokens: 10 }, writes: { 'two.txt': '2' } }, { usage: { outputTokens: 10 } }], outcome: { kind: 'result', output: 'done' } };
      const first = await new ScriptedRunner(script).run(base(dir, { ceilings: { maxRounds: 1, maxTokens: 100_000 } }));
      expect(first.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'rounds' });
      expect(first.resume).toEqual({ runner: 'scripted', version: 2, data: { roundsPlayed: 1, stage: 'scene_code', model: 'claude-sonnet-5-5' } });
      const again = new ScriptedRunner(script);
      const second = await again.run(base(dir, { resume: JSON.parse(JSON.stringify(first.resume)) }));
      expect(second.outcome).toEqual({ kind: 'result', output: 'done' });
      expect(second.usage.rounds).toBe(2);
      expect(again.sent).toHaveLength(2);
      expect(second.resume).toEqual({ runner: 'scripted', version: 2, data: { roundsPlayed: 3, stage: 'scene_code', model: 'claude-sonnet-5-5' } });
    }));

  it('asks the control plane before every paid call, with the call\'s worst case, and obeys a no: the call is not sent', () =>
    withDir(async (dir) => {
      const asked: PaidCallIntent[] = [];
      const runner = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 1_000, outputTokens: 10 } }, { usage: { inputTokens: 1_000, outputTokens: 10 } }], outcome: { kind: 'result', output: '' } });
      const end = await runner.run(base(dir, {
        pricing: sonnet,
        beforePaidCall: (c) => { asked.push(c); return asked.length < 2 ? { ok: true } : { ok: false, reason: 'the reservation is spent' }; },
      }));
      expect(asked).toHaveLength(2);
      expect(runner.sent).toHaveLength(1);
      expect(end.outcome).toMatchObject({ kind: 'failure', cause: 'not_permitted' });
      expect(end.outcome.kind === 'failure' && end.outcome.message).toMatch(/the reservation is spent/);
      // the first ask: 1,000 prompt tokens at Sonnet's dearest prompt rate ($4, a 1-hour write) + the output limit at $10
      expect(asked[0]).toMatchObject({ stage: 'scene_code', model: 'claude-sonnet-5-5', priceKey: 'claude-sonnet-5-5', promptTokens: 1_000, maxOutputTokens: 99_000, spentMicros: 0, reservationMicros: 1_000_000 });
      expect(asked[0].worstCaseMicros).toBe(1_000 * 4 + 99_000 * 10);
      expect(asked[1].spentMicros).toBe(2_100); // 1,000 in at $2 + 10 out at $10
    }));

  it('the request shape cannot ask for fast mode, US-only inference, web search, code execution or anything else outside the bound', () => {
    const ok = { model: 'claude-sonnet-5-5', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache: '1h' }] }], tools: [{ name: 'run', description: 'd', inputSchema: {} }] };
    expect(() => assertBoundableRequest(ok)).not.toThrow();
    const bad: [string, unknown][] = [
      ['fast mode', { ...ok, speed: 'fast' }],
      ['US-only inference', { ...ok, inference_geo: 'us' }],
      ['a service tier', { ...ok, service_tier: 'priority' }],
      ['a container', { ...ok, container: 'c' }],
      ['MCP servers', { ...ok, mcp_servers: [] }],
      ['an output limit chosen by the runner', { ...ok, max_tokens: 10 }],
      ['web search as a server tool', { ...ok, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
      ['code execution as a server tool', { ...ok, tools: [{ type: 'code_execution_20250825', name: 'code_execution', description: '', inputSchema: {} }] }],
      ['a server tool block', { ...ok, messages: [{ role: 'assistant', content: [{ type: 'server_tool_use', id: '1', name: 'web_search', input: {} }] }] }],
      ['a field on a message', { ...ok, messages: [{ role: 'user', content: [], speed: 'fast' }] }],
      ['a field on a block', { ...ok, messages: [{ role: 'user', content: [{ type: 'text', text: 'x', citations: [] }] }] }],
      ['a cache of another length', { ...ok, messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache: '24h' }] }] }],
    ];
    for (const [what, req] of bad) expect(() => assertBoundableRequest(req), what).toThrow(TypeError);
  });
});

describe('REQ-TECH-52 phase-3 fixes: errors are outcomes, resume state is checked, a frame can be shown', () => {
  it('P4: a counting call that fails, a control plane that throws, a callback that throws: each ends the run in a failure, never a rejection', () =>
    withDir(async (dir) => {
      const script: Script = { rounds: [{ usage: { inputTokens: 10, outputTokens: 10 } }], outcome: { kind: 'result', output: '' } };
      const a = await new ScriptedRunner(script, { countTokens: () => { throw new Error('count_tokens: 529 overloaded'); } }).run(base(dir));
      expect(a.outcome).toMatchObject({ kind: 'failure', cause: 'error', message: expect.stringMatching(/529 overloaded/) });
      expect(a.calls).toEqual([]);
      const b = await new ScriptedRunner(script).run(base(dir, { beforePaidCall: () => { throw new Error('ledger down'); } }));
      expect(b.outcome).toMatchObject({ kind: 'failure', cause: 'error', message: expect.stringMatching(/ledger down/) });
      const c = await new ScriptedRunner(script).run(base(dir, { onCall: () => { throw new Error('log full'); } }));
      expect(c.outcome).toMatchObject({ kind: 'failure', cause: 'error', message: expect.stringMatching(/log full/) });
      expect(c.calls).toHaveLength(1); // the call was made and billed: still reported
      const d = await new ScriptedRunner(script).run(base(dir, { onUsage: () => { throw new Error('usage sink'); } }));
      expect(d.outcome).toMatchObject({ kind: 'failure', cause: 'error' });
    }));

  it('P5: resume state is checked before it is trusted: another runner, another version, another stage or model, or a roundsPlayed that is not a whole number within the script ends the run as invalid_resume with no call', () =>
    withDir(async (dir) => {
      const script: Script = { rounds: [{ usage: { outputTokens: 10 } }, { usage: { outputTokens: 10 } }], outcome: { kind: 'result', output: 'done' } };
      const good = { runner: 'scripted', version: 2, data: { roundsPlayed: 1, stage: 'scene_code', model: 'claude-sonnet-5-5' } };
      const bad: unknown[] = [
        { ...good, runner: 'claude' }, { ...good, version: 1 }, { runner: 'scripted', version: 1, data: { roundsPlayed: 1 } },
        { ...good, data: { ...good.data, stage: 'check' } }, { ...good, data: { ...good.data, model: 'claude-opus-5-5' } },
        ...[99, 3, -1, 1.5, 'NaN', '1', null, Number.NaN].map((roundsPlayed) => ({ ...good, data: { ...good.data, roundsPlayed } })),
        { ...good, data: { ...good.data, extra: 1 } }, { ...good, data: null }, { ...good, data: [1] }, { runner: 'scripted', version: 2 }, 'state', null,
      ];
      for (const resume of bad) {
        const r = new ScriptedRunner(script);
        const end = await r.run(base(dir, { resume: resume as RunRequest['resume'] }));
        expect(end.outcome, JSON.stringify(resume)).toMatchObject({ kind: 'failure', cause: 'invalid_resume' });
        expect(r.sent).toHaveLength(0);
      }
      const ok = new ScriptedRunner(script);
      expect((await ok.run(base(dir, { resume: good as RunRequest['resume'] }))).outcome).toEqual({ kind: 'result', output: 'done' });
      expect(ok.sent).toHaveLength(1);
      // all rounds already played is valid: nothing to redo
      const all = new ScriptedRunner(script);
      expect((await all.run(base(dir, { resume: { ...good, data: { ...good.data, roundsPlayed: 2 } } }))).outcome).toEqual({ kind: 'result', output: 'done' });
      expect(all.sent).toHaveLength(0);
    }));

  it('I1: a user message may carry a base64 image (counted by the token count, so inside the bound); a url or file source, another media type, data that is not base64 or an image from the assistant is refused', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
    const img = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: png } };
    const req = { model: 'claude-sonnet-5-5', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, img] }], tools: [] };
    expect(() => assertBoundableRequest(req)).not.toThrow();
    expect(() => assertBoundableRequest({ ...req, messages: [{ role: 'user', content: [{ ...img, cache: '5m' }] }] })).not.toThrow();
    for (const mediaType of ['image/jpeg', 'image/gif', 'image/webp']) expect(() => assertBoundableRequest({ ...req, messages: [{ role: 'user', content: [{ ...img, source: { ...img.source, mediaType } }] }] })).not.toThrow();
    const bad: [string, unknown][] = [
      ['a url source', { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }],
      ['a file source', { type: 'image', source: { type: 'file', fileId: 'file_1' } }],
      ['another media type', { ...img, source: { ...img.source, mediaType: 'image/svg+xml' } }],
      ['data that is not base64', { ...img, source: { ...img.source, data: 'not base64!' } }],
      ['empty data', { ...img, source: { ...img.source, data: '' } }],
      ['an extra field on the source', { ...img, source: { ...img.source, url: 'x' } }],
      ['an extra field on the block', { ...img, title: 'x' }],
      ['a document block', { type: 'document', source: { type: 'base64', mediaType: 'application/pdf', data: png } }],
    ];
    for (const [what, block] of bad) expect(() => assertBoundableRequest({ ...req, messages: [{ role: 'user', content: [block] }] }), what).toThrow(TypeError);
    expect(() => assertBoundableRequest({ ...req, messages: [{ role: 'assistant', content: [img] }] }), 'from the assistant').toThrow(TypeError);
    // the gate hands the image to the counting call, so its tokens are in the count the bound rests on
    const pricing = pricingForStage('check', loadAgentConfig({}), { maxRounds: 1, maxTokens: 10_000 });
    const budget = new RunBudget({ stage: 'check', ceilings: { maxRounds: 1, maxTokens: 10_000 }, pricing });
    const client = fakeModelClient({ prompt: P(1_600), want: 5 });
    const r = await gatedModelCall(budget, client, req as never);
    expect(r.ok).toBe(true);
    expect(client.counted[0].messages[0].content[1]).toEqual(img);
    expect(client.sent[0].messages[0].content[1]).toEqual(img);
  });
});
