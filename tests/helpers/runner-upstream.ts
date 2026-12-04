// A scripted stand-in for the Anthropic Messages API, for running the REAL Agent SDK through the REAL lib/gateway at no
// cost (lib/runner tests). Mounted on tests/helpers/gateway.ts's startUpstream: each model request the gateway forwards
// is answered with the next step of a script, as the Messages API answers (a stream of message_start,
// content_block_*, ping, message_delta, message_stop; or one JSON message when the request did not ask for a stream).
//
// A step is a reply the "model" gives: text, tool calls (by our tools' short names; the MCP prefix is added), or an
// HTTP error. A step may be a function of the request it answers, so a test can look at what the SDK sent (the
// conversation so far, tool results) before choosing the reply. Token counts are made up. Nothing here talks to a
// real provider.
import type { Upstream, RecordedRequest } from './gateway';

export const MCP_PREFIX = 'mcp__viralfarm__';

/** `raw`: the name is sent as given (a tool of a plain Messages API request, not one of the agent's MCP tools). */
export interface ToolCall { name: string; input: Record<string, unknown>; id?: string; raw?: boolean }

export type ReplyStep =
  | { kind?: 'reply'; text?: string; tools?: ToolCall[]; usage?: { input?: number; output?: number; cacheRead?: number; cache5m?: number }; delayMs?: number }
  | { kind: 'error'; status: number; type: string; message: string; headers?: Record<string, string> }
  /** Hold the reply open (no bytes) until the request's socket closes, or `ms` passes. */
  | { kind: 'hang'; ms: number };

/** One model request as the SDK sent it (parsed body). */
export interface ModelRequest {
  url: string;
  headers: RecordedRequest['headers'];
  body: {
    model: string;
    stream?: boolean;
    system?: unknown;
    messages: { role: string; content: unknown }[];
    tools?: { name: string; [k: string]: unknown }[];
    [k: string]: unknown;
  };
}

export type Step = ReplyStep | ((req: ModelRequest) => ReplyStep);

export interface ScriptedModel {
  /** Every /v1/messages request answered (count_tokens excluded), parsed. */
  requests: ModelRequest[];
  /** count_tokens requests seen. */
  countTokens: number;
  /** Adds steps to the end of the script. */
  push(...steps: Step[]): void;
  /** Steps not yet used. */
  remaining(): number;
  /** Errors thrown by step functions (a failed expect inside a step): the reply was then a 500, not retried. */
  errors: unknown[];
}

let toolSeq = 0;
const toolId = () => `toolu_01Runner${String(++toolSeq).padStart(6, '0')}AAAAAAAAAA`;
let msgSeq = 0;
const msgId = () => `msg_01Runner${String(++msgSeq).padStart(6, '0')}BBBBBBBBBB`;

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** Every text block of the conversation, flattened (string content, text blocks, tool_result text). */
export function allText(req: ModelRequest): string {
  const out: string[] = [];
  const walk = (c: unknown) => {
    if (typeof c === 'string') { out.push(c); return; }
    if (Array.isArray(c)) { for (const x of c) walk(x); return; }
    if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>;
      if (o.type === 'text' && typeof o.text === 'string') out.push(o.text);
      if (o.type === 'tool_result') walk(o.content);
    }
  };
  for (const m of req.body.messages) walk(m.content);
  return out.join('\n');
}

/** The tool_result blocks in the LAST user message of a request, in order, with their text and any image blocks. */
export function lastToolResults(req: ModelRequest): { toolUseId: string; text: string; images: number; isError: boolean }[] {
  const last = [...req.body.messages].reverse().find((m) => m.role === 'user');
  if (!last || !Array.isArray(last.content)) return [];
  return (last.content as Record<string, unknown>[]).filter((b) => b.type === 'tool_result').map((b) => {
    const parts = Array.isArray(b.content) ? (b.content as Record<string, unknown>[]) : [{ type: 'text', text: String(b.content ?? '') }];
    return {
      toolUseId: String(b.tool_use_id),
      text: parts.filter((p) => p.type === 'text').map((p) => String(p.text)).join('\n'),
      images: parts.filter((p) => p.type === 'image').length,
      isError: b.is_error === true,
    };
  });
}

/** The image blocks anywhere in the last user message (not inside tool results). */
export function lastUserImages(req: ModelRequest): number {
  const last = [...req.body.messages].reverse().find((m) => m.role === 'user');
  if (!last || !Array.isArray(last.content)) return 0;
  return (last.content as Record<string, unknown>[]).filter((b) => b.type === 'image').length;
}

/**
 * Installs a scripted model on the upstream. Requests to /v1/messages take the next step; with none left the reply is
 * a 500 `api_error` with x-should-retry: false (so a test that runs past its script fails visibly and is not retried).
 */
export function scriptModel(up: Upstream, model: string, steps: Step[] = []): ScriptedModel {
  const queue: Step[] = [...steps];
  const requests: ModelRequest[] = [];
  const state = { countTokens: 0 };
  const errors: unknown[] = [];
  up.handle(async (rec, res) => {
    const url = rec.url;
    if (url.startsWith('/v1/messages/count_tokens')) {
      state.countTokens += 1;
      res.writeHead(200, ['Content-Type', 'application/json']);
      res.end(JSON.stringify({ input_tokens: 1000 }));
      return;
    }
    if (!url.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return; }
    const body = JSON.parse(rec.body.toString('utf8'));
    const req: ModelRequest = { url, headers: rec.headers, body };
    requests.push(req);
    const next = queue.shift();
    let step: ReplyStep;
    try {
      step = next === undefined
        ? { kind: 'error', status: 500, type: 'api_error', message: 'stand-in: the script has no more steps', headers: { 'x-should-retry': 'false' } }
        : typeof next === 'function' ? next(req) : next;
    } catch (e) {
      errors.push(e);
      step = { kind: 'error', status: 500, type: 'api_error', message: `stand-in: a step threw: ${(e as Error)?.message?.slice(0, 200)}`, headers: { 'x-should-retry': 'false' } };
    }
    if (step.kind === 'error') {
      res.writeHead(step.status, { 'content-type': 'application/json', 'request-id': 'req_01RunnerStandIn', ...(step.headers ?? {}) });
      res.end(JSON.stringify({ type: 'error', error: { type: step.type, message: step.message } }));
      return;
    }
    if (step.kind === 'hang') {
      await new Promise<void>((r) => { const t = setTimeout(r, step.ms); res.on('close', () => { clearTimeout(t); r(); }); });
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    const u = step.usage ?? {};
    const startUsage = {
      input_tokens: u.input ?? 1200, cache_read_input_tokens: u.cacheRead ?? 0, cache_creation_input_tokens: u.cache5m ?? 0,
      cache_creation: { ephemeral_5m_input_tokens: u.cache5m ?? 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 1, service_tier: 'standard',
    };
    const content: Record<string, unknown>[] = [];
    if (step.text) content.push({ type: 'text', text: step.text });
    for (const t of step.tools ?? []) content.push({ type: 'tool_use', id: t.id ?? toolId(), name: t.raw || t.name.startsWith('mcp__') ? t.name : MCP_PREFIX + t.name, input: t.input });
    const stopReason = (step.tools ?? []).length ? 'tool_use' : 'end_turn';
    const outputTokens = u.output ?? 60;
    const id = msgId();
    if (body.stream !== true) {
      res.writeHead(200, ['Content-Type', 'application/json', 'request-id', 'req_01RunnerStandIn']);
      res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage: { ...startUsage, output_tokens: outputTokens } }));
      return;
    }
    res.writeHead(200, ['Content-Type', 'text/event-stream; charset=utf-8', 'Cache-Control', 'no-cache', 'request-id', 'req_01RunnerStandIn']);
    res.write(ev('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: startUsage } }));
    res.write(ev('ping', { type: 'ping' }));
    content.forEach((b, index) => {
      if (b.type === 'text') {
        res.write(ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }));
        res.write(ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }));
      } else {
        res.write(ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }));
        res.write(ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }));
      }
      res.write(ev('content_block_stop', { type: 'content_block_stop', index }));
    });
    res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } }));
    res.write(ev('message_stop', { type: 'message_stop' }));
    res.end();
  });
  return {
    requests,
    get countTokens() { return state.countTokens; },
    push: (...s: Step[]) => { queue.push(...s); },
    remaining: () => queue.length,
    errors,
  };
}
