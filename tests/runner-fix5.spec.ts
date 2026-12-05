// Fix round 5 for lib/runner: tests that kill the mutation survivors docs/verification/fix-rounds-2026-12-04.md section 8
// calls real gaps. No behaviour changed for these; no SDK, no model (the tool handlers are called directly, and the
// outcome rules through decideTurnOutcome, lifted out of the run unchanged).
//
//   RN3  R1's status guard: an execution error that carries a provider status is an API error, not an unreadable record
//   RN4  R1's error_during_execution rule on its own (no "No conversation found" in the text)
//   RN5  R1's "No conversation found" rule on its own (the SDK threw, no result)
//   PM10 deliver_video is refused after a film write that follows the final
//   TL1, TL2  a tool's non-workspace error is scrubbed of the workspace's path AND its real path
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { decideTurnOutcome, type TurnEnd, type TurnResultMessage } from '../lib/runner/runner';
import { turnServer, newTurnState, type TurnContext, type TurnState } from '../lib/runner/tools';
import { StandInRenderer, StandInViewer, StandInVoice } from '../lib/runner';

const end = (over: Partial<TurnEnd>): TurnEnd => ({
  aborted: false, outcome: null, creditRefused: false, lastResult: null, threw: null, recordMissing: false,
  resuming: true, sawAssistant: false, maxTurns: 200, stderrTail: [], ...over,
});
const result = (r: Record<string, unknown>) => ({ type: 'result', ...r }) as unknown as TurnResultMessage;

describe('R1: which ends of a resumed run mean "the stored record cannot be used" (resume_failed)', () => {
  it('RN5: the SDK threw "No conversation found with session ID" and gave no result: resume_failed (the text rule alone)', () => {
    const o = decideTurnOutcome(end({ threw: 'Claude Code process exited: No conversation found with session ID: 1234' }));
    expect(o).toMatchObject({ kind: 'resume_failed', reason: expect.stringMatching(/^session_unreadable: .*No conversation found/) });
  });

  it('RN5: a result that is an error with subtype success whose text says "No conversation found": resume_failed', () => {
    const o = decideTurnOutcome(end({ lastResult: result({ subtype: 'success', is_error: true, result: 'No conversation found with session ID: x' }) }));
    expect(o.kind).toBe('resume_failed');
  });

  it('RN4: error_during_execution with no provider status and some other text (an unreadable record): resume_failed (the subtype rule alone)', () => {
    const o = decideTurnOutcome(end({ lastResult: result({ subtype: 'error_during_execution', is_error: true, errors: ['Unexpected end of JSON input'] }) }));
    expect(o).toMatchObject({ kind: 'resume_failed', reason: 'session_unreadable: Unexpected end of JSON input' });
  });

  it('RN3: error_during_execution that carries a provider status (an API error): failed with the status, the record kept', () => {
    const o = decideTurnOutcome(end({ lastResult: result({ subtype: 'error_during_execution', is_error: true, api_error_status: 500, errors: ['Internal server error'] }) }));
    expect(o).toEqual({ kind: 'failed', reason: 'api_error 500: Internal server error', ours: true });
  });

  it('none of the rules applies to a new conversation, or once the model answered: failed', () => {
    const unreadable = result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: x'] });
    expect(decideTurnOutcome(end({ resuming: false, lastResult: unreadable })).kind).toBe('failed');
    expect(decideTurnOutcome(end({ sawAssistant: true, lastResult: unreadable })).kind).toBe('failed');
    expect(decideTurnOutcome(end({ resuming: false, threw: 'No conversation found' }))).toMatchObject({ kind: 'failed', reason: 'sdk: No conversation found' });
  });

  it('the rules before R1 still win: an abort, a recorded outcome, a credit refusal, a missing record', () => {
    const r = result({ subtype: 'error_during_execution', is_error: true, errors: ['x'] });
    expect(decideTurnOutcome(end({ aborted: true, lastResult: r }))).toEqual({ kind: 'failed', reason: 'aborted', ours: true });
    expect(decideTurnOutcome(end({ outcome: { kind: 'question', text: 'q' }, lastResult: r }))).toEqual({ kind: 'question', text: 'q' });
    expect(decideTurnOutcome(end({ lastResult: result({ subtype: 'success', is_error: true, api_error_status: 402, result: 'x' }) }))).toEqual({ kind: 'out_of_credits' });
    expect(decideTurnOutcome(end({ recordMissing: true, lastResult: r })).kind).toBe('resume_failed');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The tools, called through the MCP server's handlers
// ---------------------------------------------------------------------------------------------------------------------

type Handler = (a: unknown, extra: unknown) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function tools(over: Partial<TurnContext['tools']> = {}, workspaceDir?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-runner-fix5-'));
  dirs.push(root);
  const ws = workspaceDir ?? path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const state: TurnState = newTurnState();
  const ctx: TurnContext = {
    projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, signal: new AbortController().signal,
    tools: { renderer: new StandInRenderer(0), voice: new StandInVoice(0), viewer: new StandInViewer(), balanceOf: async () => 100_000_000, ...over },
    lowCreditsThresholdMicroCredits: 0,
    onSavePoint: async () => {}, onToolOutput: async () => {},
  };
  const server = turnServer(ctx, state);
  const reg = (server.instance as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools;
  const call = async (name: string, args: unknown) => {
    const r = await reg[name].handler(args, {});
    return { text: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), isError: r.isError === true };
  };
  return { root, ws, state, call };
}

describe('PM10: deliver_video after a write that follows the final', () => {
  it('a film write after render_final: deliver_video refused, nothing recorded; render_final again: delivered', async () => {
    const t = tools();
    expect((await t.call('write_file', { path: 'film/film.js', content: '// v1' })).isError).toBe(false);
    expect((await t.call('make_voice', { text: 'Hello there.' })).isError).toBe(false);
    expect((await t.call('render_final', { beats: [{ shot: 'a', word: 0 }] })).isError).toBe(false);
    expect((await t.call('write_file', { path: 'film/film.js', content: '// v2' })).isError).toBe(false);
    const refused = await t.call('deliver_video', { summary: 'v1' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/changed after the last final.*render_final again/);
    expect(t.state.outcome).toBeNull();
    expect((await t.call('render_final', { beats: [{ shot: 'a', word: 0 }] })).isError).toBe(false);
    const ok = await t.call('deliver_video', { summary: 'v2' });
    expect(ok.isError).toBe(false);
    expect(t.state.outcome).toMatchObject({ kind: 'video', summary: 'v2' });
  });

  it('no write after the final: delivered at once (the rule is not stricter than it says)', async () => {
    const t = tools();
    await t.call('write_file', { path: 'film/film.js', content: '// v1' });
    await t.call('make_voice', { text: 'Hello there.' });
    await t.call('render_final', { beats: [{ shot: 'a', word: 0 }] });
    expect((await t.call('deliver_video', { summary: 'v1' })).isError).toBe(false);
  });
});

describe('TL1, TL2: a tool\'s own error never shows the workspace\'s host path', () => {
  it('a renderer that fails with the workspace path in its message: the agent reads "." for it, never the path', async () => {
    let ws = '';
    const t = tools({ renderer: { render: async () => { throw new Error(`ENOENT: no such file, open '${ws}/renders/draft.mp4' (under ${ws})`); } } as never });
    ws = t.ws;
    await t.call('write_file', { path: 'film/film.js', content: '// v1' });
    await t.call('make_voice', { text: 'Hello there.' });
    const r = await t.call('render_draft', { beats: [{ shot: 'a', word: 0 }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("render_draft failed: ENOENT: no such file, open 'renders/draft.mp4' (under .)");
    expect(r.text).not.toContain(ws);
    expect(r.text).not.toContain(t.root);
  });

  it('the workspace given through a link: an error naming its REAL path is scrubbed too', async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-runner-fix5-real-'));
    dirs.push(real);
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-runner-fix5-link-'));
    dirs.push(holder);
    const link = path.join(holder, 'ws');
    fs.symlinkSync(real, link);
    const realPath = fs.realpathSync(real);
    const t = tools({ renderer: { render: async () => { throw new Error(`EACCES: permission denied, open '${realPath}/renders/draft.mp4'`); } } as never }, link);
    await t.call('write_file', { path: 'film/film.js', content: '// v1' });
    await t.call('make_voice', { text: 'Hello there.' });
    const r = await t.call('render_draft', { beats: [{ shot: 'a', word: 0 }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("EACCES: permission denied, open 'renders/draft.mp4'");
    expect(r.text).not.toContain(realPath);
  });
});
