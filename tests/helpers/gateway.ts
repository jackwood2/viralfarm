// Test helpers for lib/gateway: a stand-in for the Anthropic Messages API, realistic reply bodies, an in-memory
// Charger, and a raw HTTP client that keeps every byte and when it arrived.
//
// The reply bodies follow the shapes of the Messages API (a `message` object with `usage`; a stream of
// message_start, content_block_*, ping, message_delta and message_stop events; an `error` object). Token counts are
// made up. Nothing here talks to a real provider.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Charger, CloseCall, MeasuredCall } from '../../lib/gateway';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

export interface WireUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null;
  server_tool_use?: Record<string, number> | null;
  service_tier?: string | null;
  [k: string]: unknown;
}

export function wireUsage(u: { input: number; output: number; cacheRead?: number; cache5m?: number; cache1h?: number }): WireUsage {
  const c5 = u.cache5m ?? 0;
  const c1 = u.cache1h ?? 0;
  return {
    input_tokens: u.input,
    cache_creation_input_tokens: c5 + c1,
    cache_read_input_tokens: u.cacheRead ?? 0,
    cache_creation: { ephemeral_5m_input_tokens: c5, ephemeral_1h_input_tokens: c1 },
    output_tokens: u.output,
    service_tier: 'standard',
  };
}

export function messageJson(model: string, usage: WireUsage, text = 'Here is the plan for the video.'): string {
  return JSON.stringify({
    id: 'msg_01XFDUDYJgAACzvnptvVoYEL',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  });
}

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** A streamed reply as the Messages API sends it, ping events included. The text has multi-byte characters. */
export function sseEvents(model: string, start: WireUsage, finalOutputTokens: number, opts: { pings?: number } = {}): string[] {
  const pings = opts.pings ?? 2;
  const out: string[] = [];
  out.push(ev('message_start', {
    type: 'message_start',
    message: { id: 'msg_014p7gG3wDgGV9EUtLvnow3U', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...start, output_tokens: 1 } },
  }));
  out.push(ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  for (let i = 0; i < pings; i++) out.push(ev('ping', { type: 'ping' }));
  out.push(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Opening shot: a café at dawn — ' } }));
  out.push(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'steam, light, a cat. 🐈' } }));
  out.push(ev('content_block_stop', { type: 'content_block_stop', index: 0 }));
  out.push(ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: finalOutputTokens } }));
  out.push(ev('message_stop', { type: 'message_stop' }));
  return out;
}

export const OVERLOADED_BODY = JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' });

// ---------------------------------------------------------------------------------------------
// The stand-in upstream
// ---------------------------------------------------------------------------------------------

export interface RecordedRequest {
  method: string;
  url: string;
  rawHeaders: string[];
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export type UpstreamHandler = (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>;

export interface Upstream {
  url: string;
  requests: RecordedRequest[];
  /** The handler for the next requests (until replaced). */
  handle(h: UpstreamHandler): void;
  close(): Promise<void>;
}

export async function startUpstream(): Promise<Upstream> {
  const requests: RecordedRequest[] = [];
  let handler: UpstreamHandler = (_r, res) => { res.writeHead(500); res.end('no handler'); };
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rec: RecordedRequest = { method: req.method ?? '', url: req.url ?? '', rawHeaders: req.rawHeaders, headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(rec);
      void Promise.resolve(handler(rec, res)).catch((e) => { res.destroy(e as Error); });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    handle: (h) => { handler = h; },
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/** Replies with JSON (status 200 unless given), with the given extra headers. */
export const jsonReply = (body: string, status = 200, headers: string[] = []): UpstreamHandler => (_req, res) => {
  res.writeHead(status, ['Content-Type', 'application/json', 'request-id', 'req_011CSHoEeqs5C35K2UUqR7Fy', ...headers]);
  res.end(body);
};

/** Sends a stream as the given byte chunks, with a pause between them so each is its own TCP write. */
export const sseReply = (chunks: Buffer[], opts: { gapMs?: number; endWith?: 'end' | 'destroy'; beforeChunk?: (i: number) => Promise<void> } = {}): UpstreamHandler => async (_req, res) => {
  res.writeHead(200, ['Content-Type', 'text/event-stream; charset=utf-8', 'Cache-Control', 'no-cache', 'request-id', 'req_018EeWyXxfu5pfWkrYcMdjWG']);
  res.flushHeaders();
  for (let i = 0; i < chunks.length; i++) {
    if (opts.beforeChunk) await opts.beforeChunk(i);
    res.write(chunks[i]);
    await sleep(opts.gapMs ?? 2);
  }
  if (opts.endWith === 'destroy') res.socket?.destroy();
  else res.end();
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cuts a buffer into pieces of `size` bytes (the last may be shorter). */
export function chop(buf: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------------------------
// The in-memory Charger
// ---------------------------------------------------------------------------------------------

export interface FakeCall {
  callId: string;
  creatorId: string;
  projectId: string;
  runId?: string;
  model: string;
  state: 'open' | 'closed' | 'abandoned';
  costUsdMicros?: number;
  usage?: CloseCall['usage'];
  providerRequestId?: string | null;
  /** false: the cost is a floor (closeCall with confirmed: false). */
  confirmed?: boolean;
  unpricedReason?: string;
  reason?: string;
  /** What abandonCall carried as measured (a closeCall that failed every retry). */
  measured?: MeasuredCall;
}

export class FakeCharger implements Charger {
  balances = new Map<string, number>();
  calls = new Map<string, FakeCall>();
  /** Every abandonCall, in order: what "raised to the team" stands for here. */
  alerts: { callId: string; reason: string; measured?: MeasuredCall }[] = [];
  /** Every closeCall with confirmed: false (a floor deducted, and raised to the team), in order. */
  floors: { callId: string; costUsdMicros: number; unpricedReason: string }[] = [];
  canSpendAsked: string[] = [];

  constructor(balances: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(balances)) this.balances.set(k, v);
  }
  balance(creatorId: string): number { return this.balances.get(creatorId) ?? 0; }
  async canSpend(creatorId: string): Promise<boolean> {
    this.canSpendAsked.push(creatorId);
    return this.balance(creatorId) > 0;
  }
  async openCall(c: { callId: string; creatorId: string; projectId: string; runId?: string; model: string }): Promise<void> {
    if (this.calls.has(c.callId)) throw new Error(`call ${c.callId} opened twice`);
    this.calls.set(c.callId, { ...c, state: 'open' });
  }
  async closeCall(c: CloseCall): Promise<void> {
    const call = this.calls.get(c.callId);
    if (!call) throw new Error(`closeCall for unknown call ${c.callId}`);
    if (call.state !== 'open') throw new Error(`call ${c.callId} closed when ${call.state}`);
    Object.assign(call, { state: 'closed', costUsdMicros: c.costUsdMicros, usage: c.usage, providerRequestId: c.providerRequestId, confirmed: c.confirmed });
    if (!c.confirmed) {
      call.unpricedReason = c.unpricedReason;
      this.floors.push({ callId: c.callId, costUsdMicros: c.costUsdMicros, unpricedReason: c.unpricedReason });
    }
    this.balances.set(call.creatorId, this.balance(call.creatorId) - c.costUsdMicros);
  }
  async abandonCall(c: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void> {
    const call = this.calls.get(c.callId);
    if (!call) throw new Error(`abandonCall for unknown call ${c.callId}`);
    if (call.state !== 'open') throw new Error(`call ${c.callId} abandoned when ${call.state}`);
    call.state = 'abandoned';
    call.reason = c.reason;
    if (c.measured) call.measured = c.measured;
    this.alerts.push(c);
  }
  list(): FakeCall[] { return [...this.calls.values()]; }
}

// ---------------------------------------------------------------------------------------------
// A raw client
// ---------------------------------------------------------------------------------------------

export interface ClientReply {
  status: number;
  statusMessage: string;
  rawHeaders: string[];
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** Each chunk as it arrived, with the time it arrived. */
  chunks: { at: number; data: Buffer }[];
}

export interface SendOptions {
  path?: string;
  /** Raw header list, as [name, value, name, value, ...]. Content-Length is added. */
  headers?: string[];
  body?: string | Buffer;
  /** Called with each chunk as it arrives; return 'abort' to drop the connection there. */
  onChunk?: (data: Buffer, soFar: number) => void | 'abort';
}

export function send(baseUrl: string, o: SendOptions = {}): Promise<ClientReply & { aborted: boolean }> {
  const url = new URL(o.path ?? '/v1/messages', baseUrl);
  const body = o.body === undefined ? Buffer.alloc(0) : Buffer.from(o.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname, port: url.port, method: 'POST', path: url.pathname + url.search,
      headers: ['Host', url.host, ...(o.headers ?? []), 'Content-Length', String(body.length)],
      agent: false,
    }, (res) => {
      const chunks: { at: number; data: Buffer }[] = [];
      let aborted = false;
      const done = () => resolve({ status: res.statusCode ?? 0, statusMessage: res.statusMessage ?? '', rawHeaders: res.rawHeaders, headers: res.headers, body: Buffer.concat(chunks.map((c) => c.data)), chunks, aborted });
      res.on('data', (d: Buffer) => {
        chunks.push({ at: Date.now(), data: d });
        if (o.onChunk && o.onChunk(d, chunks.length) === 'abort' && !aborted) {
          aborted = true;
          req.destroy();
          done();
        }
      });
      res.on('end', () => { if (!aborted) done(); });
      res.on('error', () => { if (!aborted) { aborted = true; done(); } });
      res.on('aborted', () => { if (!aborted) { aborted = true; done(); } });
    });
    req.on('error', (e) => reject(e));
    req.end(body);
  });
}

/** The value of a header in a raw list, by case-insensitive name (all values, in order). */
export const rawValues = (raw: string[], name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name.toLowerCase()) out.push(raw[i + 1]);
  return out;
};

export const ANTHROPIC_HEADERS = (token: string) => [
  'x-api-key', token,
  'anthropic-version', '2023-06-01',
  'anthropic-beta', 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
  'content-type', 'application/json',
  'x-claude-code-session-id', 'sess-from-client',
];

export const requestBody = (model: string, stream: boolean, prompt = 'Make a 30 second video about a cat in a café') =>
  JSON.stringify({ model, max_tokens: 1024, stream, messages: [{ role: 'user', content: prompt }] });
