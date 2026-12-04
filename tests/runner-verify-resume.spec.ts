// Verifier (2026-12-04, projects-runner-render pass): resuming a project's conversation from its record, on the REAL
// Agent SDK through the REAL lib/gateway with the scripted stand-in model. No cost, no Docker.
//
// Attacked: a record from another project; a record cut where a worker would be killed (after the assistant's tool
// call was mirrored, before its result); a record holding entries that are not the SDK's; a record whose entries were
// all dropped. The stand-in model here checks what the real Messages API checks for this case: every tool_use in an
// assistant message must have its tool_result in the next user message, or the request is a 400
// invalid_request_error (docs/evidence/agent-sdk.md does not cover it; the API rule is the Messages API's tool-use
// contract).
//
// A FAULT test fails now; a RISK test passes and records what was found.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startHarness, turn, CREATOR, type Harness } from './helpers/runner-harness';
import { allText, type ModelRequest, type ReplyStep } from './helpers/runner-upstream';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h?.close(); });

/** The tool_use ids of assistant messages that have no tool_result in the message after them. */
function unpaired(req: ModelRequest): string[] {
  const out: string[] = [];
  const ms = req.body.messages;
  ms.forEach((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return;
    const ids = (m.content as { type: string; id?: string }[]).filter((b) => b.type === 'tool_use').map((b) => b.id!);
    const next = ms[i + 1];
    const got = new Set(next && Array.isArray(next.content) ? (next.content as { type: string; tool_use_id?: string }[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []);
    for (const id of ids) if (!got.has(id)) out.push(id);
  });
  return out;
}

/** A step that answers as the real API would for an unpaired tool_use, else as `then`. */
const strict = (then: ReplyStep) => (req: ModelRequest): ReplyStep => {
  const u = unpaired(req);
  if (u.length) return { kind: 'error', status: 400, type: 'invalid_request_error', message: `messages: tool_use ids were found without tool_result blocks immediately after: ${u.join(', ')}` };
  return then;
};

const key = (projectId: string, sessionId: string) => `${projectId}\u0000${sessionId}`;

describe('runner-verify: resuming from the record', () => {
  it('RISK a session id from another project is not found under this project: resume_failed, nothing sent', async () => {
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'secret question of project A' } }] });
    const a = await turn(h, { kind: 'idea', text: 'PROJECT-A-IDEA-9911', wants: 'video' });
    expect(a.outcome.kind).toBe('question');
    const before = h.model.requests.length;
    const r = await h.runner.runTurn({
      projectId: 'project-B', creatorId: CREATOR, turnId: 'tb', sessionId: a.sessionId, input: { kind: 'answer', text: 'go', wants: 'video' },
      recap: null, marked: null, workspaceDir: h.newWorkspace(), references: [], signal: new AbortController().signal,
    }, { onSavePoint: async () => {}, onToolOutput: async () => {} });
    expect(r.outcome.kind).toBe('resume_failed');
    expect(h.model.requests.length).toBe(before);
  });

  it('RISK a record cut after the assistant\'s tool call (a worker killed while a tool ran): the CLI repairs it (no unpaired tool_use is sent) and the turn goes on', async () => {
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: '// v1' } }] },
      { tools: [{ name: 'ask_creator', input: { question: 'q1' } }] },
    );
    const t1 = await turn(h, { kind: 'idea', text: 'A cut record.', wants: 'video' });
    expect(t1.outcome.kind).toBe('question');
    const k = key('project-1', t1.sessionId);
    const rec = h.store.records.get(k)!;
    // Keep the record up to and including the first assistant entry that holds a tool_use (write_file), as a worker
    // killed while the tool ran would leave it with eager flushing.
    const cut = rec.findIndex((e) => JSON.stringify(e).includes('"tool_use"') && JSON.stringify(e).includes('write_file'));
    expect(cut).toBeGreaterThan(-1);
    h.store.records.set(k, rec.slice(0, cut + 1));
    h.model.push(strict({ tools: [{ name: 'ask_creator', input: { question: 'resumed fine' } }] }));
    const t2 = await turn(h, { kind: 'resume' }, { sessionId: t1.sessionId });
    const req = h.model.requests.at(-1)!;
    expect(unpaired(req)).toEqual([]);
    expect(t2.outcome).toEqual({ kind: 'question', text: 'resumed fine' });
  });

  // Retitled in the fix-rounds pass (assertions unchanged): R1, closed in 99ebcac (was FAULT (medium)).
  it('a record that loads but that the CLI cannot read (entries not in its format, e.g. after a CLI upgrade) ends resume_failed with nothing sent, so lib/projects starts the new conversation with the recap (REQ-TECH-75; R1, closed in 99ebcac)', async () => {
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'q1' } }] });
    const t1 = await turn(h, { kind: 'idea', text: 'garbage record', wants: 'video' });
    const k = key('project-1', t1.sessionId);
    h.store.records.set(k, [{ hello: 'world' }, 'a string', 42, null, { type: 'user', message: 'not a message' }]);
    h.model.push(strict({ tools: [{ name: 'ask_creator', input: { question: 'q2' } }] }));
    const t2 = await turn(h, { kind: 'answer', text: 'go', wants: 'video' }, { sessionId: t1.sessionId });
    // Measured: { kind: 'failed', reason: 'error_during_execution: No conversation found with session ID: <id>', ours: true }
    expect(h.model.requests.length).toBe(1);
    expect(t2.outcome.kind).toBe('resume_failed');
  });

  it('RISK a record whose entries were all dropped (an empty list): resume_failed, nothing sent', async () => {
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'q1' } }] });
    const t1 = await turn(h, { kind: 'idea', text: 'empty record', wants: 'video' });
    h.store.records.set(key('project-1', t1.sessionId), []);
    const before = h.model.requests.length;
    const t2 = await turn(h, { kind: 'answer', text: 'go', wants: 'video' }, { sessionId: t1.sessionId });
    expect(t2.outcome.kind).toBe('resume_failed');
    expect(h.model.requests.length).toBe(before);
  });
});
