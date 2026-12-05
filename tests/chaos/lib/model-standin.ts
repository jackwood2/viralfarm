// A stand-in for Anthropic's Messages API for the chaos suite: answers as tools/studio's `--dry` model does (its
// `dryReply`, the same small rules), streamed as tests/helpers/runner-upstream.ts streams, and can be told to be slow,
// fail, hang before or in the middle of a reply, cut a reply, or answer nonsense, for the requests a filter picks.
//
// It keeps the record a provider's bill would be checked against: every reply it finished (status 200, the stream
// ended with message_stop) is BILLED, under the unique `request-id` it sent (lib/gateway stores that id on the call's
// row, credit_model_calls.provider_request_id). A reply cut after it began (message_start sent) is MAYBE billed (the
// provider's evidence does not say whether a cut reply is billed: lib/gateway's README). An error reply is not billed.
//
// Each request is tagged with the creator and project it is for, from the `[chaos <creator>/<project>]` marker the
// suite's workload puts in every idea (it is in every later request of that conversation, and in a recap).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import { dryReply } from '../../../tools/studio/dry';
import { SAMPLE_BEATS, SAMPLE_FILM, sampleText } from '../../helpers/render-fixtures';
import { MCP_PREFIX, type ModelRequest, type ReplyStep } from '../../helpers/runner-upstream';

export type ModelFault =
  | { kind: 'slow'; ms: number }
  | { kind: 'error'; status: number; type: string; retry?: boolean }
  | { kind: 'hang' }                     // no bytes until the client goes away
  | { kind: 'hang_mid_stream' }          // message_start and the first block, then nothing until the client goes away
  | { kind: 'cut_mid_stream' }           // message_start, then the connection is cut
  | { kind: 'nonsense'; variant: 'garbage' | 'bad_json' | 'unknown_tool' | 'wrong_types' };

export interface ModelFaultRule {
  id: string;
  /** Which requests: by tag (creator or project), by kind, or all. */
  match: (r: { tag: string | null; screening: boolean; n: number }) => boolean;
  fault: ModelFault;
  /** How many requests it applies to (default: every match). */
  times?: number;
}

export interface ModelRecord {
  n: number;
  requestId: string;
  tag: string | null;
  screening: boolean;
  /** What the reply was: billed (finished), maybe (cut after it began), none (error, hang with no bytes). */
  billed: 'yes' | 'maybe' | 'no';
  usage: { input: number; output: number } | null;
  startedAt: number;
  endedAt: number | null;
  fault: string | null;
  step: string;
  /** The SDK's session id the request came with (x-claude-code-session-id), when it sent one. */
  session: string | null;
  /** The creator's marker was NOT in the conversation; the tag was found from the session instead. */
  markerMissing: boolean;
}

export interface RequestHook {
  /** Called when a /v1/messages request has been read, before the reply is chosen. The reply waits for it. */
  (r: { n: number; tag: string | null; screening: boolean; step: string }): Promise<void> | void;
}

export interface ModelStandIn {
  url: string;
  records: ModelRecord[];
  rules: ModelFaultRule[];
  /** Requests being answered now. */
  inFlight(): number;
  onRequest: RequestHook | null;
  /** Which script answers: tools/studio's dry rules, or the docker render script. */
  script: 'dry' | 'docker';
  /** Finds a request's project tag from its SDK session id, when the conversation no longer holds the marker. */
  tagOfSession: ((session: string) => Promise<string | null>) | null;
  close(): Promise<void>;
}

const TAG = /\[chaos ([a-z0-9]+\/[a-z0-9]+)\]/;
const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function textOfRequest(body: ModelRequest['body']): string {
  const out: string[] = [];
  const walk = (c: unknown) => {
    if (typeof c === 'string') { out.push(c); return; }
    if (Array.isArray(c)) { for (const x of c) walk(x); return; }
    if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>;
      if (typeof o.text === 'string') out.push(o.text);
      if (o.content !== undefined) walk(o.content);
    }
  };
  walk(body.messages);
  return out.join('\n');
}

/**
 * The `docker` script, for the scenarios that render in a real job container (WORKER_RENDERER=sandbox): the engine's
 * sample film, the voice of its words, a DRAFT render (a final takes minutes in software), then a plan shown. A render
 * that failed is reported to the creator as a question (the agent is told; whether it tries again is its choice).
 */
function dockerReply(req: ModelRequest, tag: string | null): ReplyStep {
  if ((req.body.tools ?? []).some((t) => t.name === 'verdict')) return dryReply(req);
  const msgs = req.body.messages;
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const blocksOf = (c: unknown): { type?: string; text?: string; name?: string; content?: unknown }[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []);
  const said = blocksOf(lastUser?.content).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  if (/The creator's (idea|answer|notes on the video):|Credits were added|This project's earlier conversation/.test(said)) {
    return { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: fs.readFileSync(SAMPLE_FILM, 'utf8') } }] };
  }
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  const called = blocksOf(lastAssistant?.content).filter((b) => b.type === 'tool_use').map((b) => String(b.name ?? '').replace(/^mcp__viralfarm__/, '')).pop();
  const result = blocksOf(lastUser?.content).filter((b) => b.type === 'tool_result').map((b) => blocksOf(b.content).filter((x) => x.type === 'text').map((x) => x.text).join('\n')).join('\n');
  const ask = (q: string): ReplyStep => ({ tools: [{ name: 'ask_creator', input: { question: `Chaos docker run: ${q.slice(0, 300)}` } }] });
  if (called === 'write_file') return { tools: [{ name: 'make_voice', input: { text: `${sampleText()} Chaos voice for ${(tag ?? 'x/y').replace('/', ' ')} here.` } }] };
  if (called === 'make_voice') return /Voice made/.test(result) ? { tools: [{ name: 'render_draft', input: { beats: SAMPLE_BEATS } }] } : ask(`the voice was not made: ${result}`);
  if (called === 'render_draft') {
    if (/Draft rendered/.test(result)) return { tools: [{ name: 'show_plan', input: { title: 'Chaos plan', markdown: '# Plan\n\nThe draft rendered.' } }] };
    // As an agent would: one more try, then ask.
    const tries = msgs.filter((m) => m.role === 'assistant').flatMap((m) => blocksOf(m.content)).filter((b) => b.type === 'tool_use' && String(b.name ?? '').endsWith('render_draft')).length;
    return tries < 2 ? { tools: [{ name: 'render_draft', input: { beats: SAMPLE_BEATS } }] } : ask(`the render did not work: ${result}`);
  }
  return ask(`nothing to do next (last tool: ${called ?? 'none'})`);
}

/** The dry model's reply, with the voice's words carrying the project's tag (so the voice stand-in knows whose it is). */
export function chaosReply(req: ModelRequest, tag: string | null, script: 'dry' | 'docker' = 'dry'): ReplyStep {
  if (script === 'docker') return dockerReply(req, tag);
  const step = dryReply(req) as ReplyStep & { tools?: { name: string; input: Record<string, unknown> }[] };
  if (step.tools) {
    for (const t of step.tools) {
      if (t.name === 'make_voice' && tag) t.input = { ...t.input, text: `Chaos voice for ${tag.replace('/', ' ')} here.` };
    }
  }
  return step;
}

export async function startModelStandIn(model: string): Promise<ModelStandIn> {
  const records: ModelRecord[] = [];
  const rules: ModelFaultRule[] = [];
  const used = new Map<string, number>();
  let n = 0;
  let seq = 0;
  let inFlight = 0;
  const sockets = new Set<import('node:net').Socket>();
  const self: ModelStandIn = { url: '', records, rules, inFlight: () => inFlight, onRequest: null, script: 'dry', tagOfSession: null, close: async () => {} };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { void handle(req, res, Buffer.concat(chunks)).catch(() => { try { res.destroy(); } catch { /* gone */ } }); });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer): Promise<void> {
    const url = req.url ?? '';
    if (url.startsWith('/v1/messages/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1000}'); return; }
    if (!url.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return; }
    let body: ModelRequest['body'];
    try { body = JSON.parse(raw.toString('utf8')); } catch { res.writeHead(400); res.end('{}'); return; }
    const mreq: ModelRequest = { url, headers: req.headers as ModelRequest['headers'], body };
    const screening = (body.tools ?? []).some((t) => t.name === 'verdict');
    const session = typeof req.headers['x-claude-code-session-id'] === 'string' ? req.headers['x-claude-code-session-id'] : null;
    let tag = TAG.exec(textOfRequest(body))?.[1] ?? null;
    let markerMissing = false;
    if (!tag && !screening && session && self.tagOfSession) { tag = await self.tagOfSession(session).catch(() => null); markerMissing = tag !== null; }
    const me = ++n;
    inFlight += 1;
    const requestId = `req_chaos_${String(++seq).padStart(6, '0')}_${Math.random().toString(36).slice(2, 8)}`;
    let step: ReplyStep;
    try { step = chaosReply(mreq, tag, self.script); } catch (e) { step = { kind: 'error', status: 500, type: 'api_error', message: String(e) }; }
    const stepName = step.kind === 'error' ? 'error' : step.kind === 'hang' ? 'hang' : (step.tools ?? []).map((t) => t.name).join('+') || 'text';
    const rec: ModelRecord = { n: me, requestId, tag, screening, billed: 'no', usage: null, startedAt: Date.now(), endedAt: null, fault: null, step: stepName, session, markerMissing };
    records.push(rec);
    try {
      if (self.onRequest) await self.onRequest({ n: me, tag, screening, step: stepName });
      const rule = rules.find((r) => r.match({ tag, screening, n: me }) && (r.times === undefined || (used.get(r.id) ?? 0) < r.times));
      let fault: ModelFault | null = null;
      if (rule) { used.set(rule.id, (used.get(rule.id) ?? 0) + 1); fault = rule.fault; rec.fault = `${rule.id}:${fault.kind}`; }
      if (fault?.kind === 'slow') await new Promise((r) => setTimeout(r, fault.ms));
      if (fault?.kind === 'error') {
        res.writeHead(fault.status, { 'content-type': 'application/json', 'request-id': requestId, ...(fault.retry === false ? { 'x-should-retry': 'false' } : {}) });
        res.end(JSON.stringify({ type: 'error', error: { type: fault.type, message: 'chaos stand-in: failing on purpose' } }));
        return;
      }
      if (fault?.kind === 'hang') { await untilGone(res); return; }
      if (fault?.kind === 'nonsense' && fault.variant === 'garbage') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': requestId });
        res.end('\u0000\u0001 this is not an event stream }}}{{{\n\n');
        return;
      }
      if (fault?.kind === 'nonsense' && fault.variant === 'bad_json') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': requestId });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":\n\n');
        res.end();
        return;
      }
      if (fault?.kind === 'nonsense' && fault.variant === 'unknown_tool' && step.kind !== 'error' && step.kind !== 'hang') step = { ...step, tools: [{ name: 'no_such_tool_chaos', input: { x: 1 } }] };
      if (fault?.kind === 'nonsense' && fault.variant === 'wrong_types' && step.kind !== 'error' && step.kind !== 'hang' && step.tools?.length) step = { ...step, tools: step.tools.map((t) => ({ ...t, input: { text: 42, path: ['x'], beats: 'none' } })) };
      if (step.kind === 'error') { res.writeHead(500, { 'content-type': 'application/json', 'request-id': requestId }); res.end('{"type":"error","error":{"type":"api_error","message":"stand-in"}}'); return; }
      if (step.kind === 'hang') { await untilGone(res); return; }
      await stream(res, body, step, requestId, rec, fault);
    } finally {
      rec.endedAt = Date.now();
      inFlight -= 1;
    }
  }

  async function stream(res: http.ServerResponse, body: ModelRequest['body'], step: Exclude<ReplyStep, { kind: 'error' } | { kind: 'hang' }>, requestId: string, rec: ModelRecord, fault: ModelFault | null): Promise<void> {
    const u = step.usage ?? {};
    const input = u.input ?? 1200;
    const output = u.output ?? 60;
    const startUsage = { input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 1, service_tier: 'standard' };
    const content: Record<string, unknown>[] = [];
    if (step.text) content.push({ type: 'text', text: step.text });
    for (const t of step.tools ?? []) content.push({ type: 'tool_use', id: `toolu_chaos${Math.random().toString(36).slice(2, 14)}`, name: t.raw || t.name.startsWith('mcp__') ? t.name : MCP_PREFIX + t.name, input: t.input });
    const stopReason = (step.tools ?? []).length ? 'tool_use' : 'end_turn';
    const id = `msg_chaos${Math.random().toString(36).slice(2, 14)}`;
    // The client went away before the reply began: nothing was generated, nothing billed.
    if (res.destroyed || res.socket?.destroyed || res.socket === null) return;
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId });
      if (fault?.kind === 'cut_mid_stream' || fault?.kind === 'hang_mid_stream') {
        res.write('{"id":"' + id + '","type":"message",');
        rec.billed = 'maybe';
        rec.usage = { input, output: 0 };
        if (fault.kind === 'cut_mid_stream') { res.socket?.destroy(); return; }
        await untilGone(res);
        return;
      }
      await endOk(res, JSON.stringify({ id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage: { ...startUsage, output_tokens: output } }));
      rec.billed = 'yes';
      rec.usage = { input, output };
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'request-id': requestId });
    res.write(ev('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: startUsage } }));
    rec.billed = 'maybe';
    rec.usage = { input, output: 0 };
    if (fault?.kind === 'cut_mid_stream') { await new Promise((r) => setTimeout(r, 20)); res.socket?.destroy(); return; }
    res.write(ev('ping', { type: 'ping' }));
    content.forEach((b, index) => {
      if (b.type === 'text') {
        res.write(ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }));
        res.write(ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }));
      } else {
        res.write(ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }));
        res.write(ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }));
      }
      if (index === 0 && fault?.kind === 'hang_mid_stream') return;
      res.write(ev('content_block_stop', { type: 'content_block_stop', index }));
    });
    if (fault?.kind === 'hang_mid_stream') { await untilGone(res); return; }
    res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: output } }));
    const ok = await endOk(res, ev('message_stop', { type: 'message_stop' }));
    if (ok) { rec.billed = 'yes'; rec.usage = { input, output }; }
  }

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  self.close = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return self;
}

/** Ends the reply; true if the last bytes were handed to the socket (the provider's side of a finished reply). */
function endOk(res: http.ServerResponse, last: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.destroyed || res.socket?.destroyed) return resolve(false);
    res.end(last, () => resolve(true));
    res.once('close', () => resolve(res.writableFinished));
  });
}

function untilGone(res: http.ServerResponse): Promise<void> {
  return new Promise((r) => {
    if (res.destroyed) return r();
    res.once('close', () => r());
  });
}
