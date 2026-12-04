// The model gateway (REQ-TECH-69 to 73): an HTTP server between the Agent SDK and the Messages API.
//
//   POST /v1/messages[?...]               authenticated by a run credential, balance checked, recorded, forwarded,
//                                         measured from the reply, charged
//   POST /v1/messages/count_tokens[?...]  authenticated by a run credential, forwarded, not checked or charged
//   anything else                         404, nothing forwarded
//
// Transparency (REQ-TECH-72): request headers are forwarded as received (names, values, order, repeats) except the
// hop-by-hop ones, those named in Connection, Host and Content-Length (set for the upstream), the client's
// credential (x-api-key, Authorization: replaced by the provider's key) and Accept-Encoding, replaced by `identity`.
// Why identity rather than forwarding the client's Accept-Encoding and decoding a copy: the usage can then be read
// from the very bytes passed on, with no decoder in the path; a compressed SSE stream can be held back by the
// compressor, which works against "pass a stream on as it arrives"; and the client accepts an uncompressed reply
// whatever it asked for. The cost is bandwidth between the gateway and the provider. A reply compressed anyway is
// passed on unchanged and a decoded copy is measured (./meter.ts). The reply's status, status text, headers (except
// hop-by-hop ones) and body bytes are passed on unchanged, each chunk as it arrives.
import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { loadPriceTable, type PriceEntry } from '../agent/prices';
import { ReplyMeter, type Measured } from './meter';
import { defaultCreditRefusal, gatewayError } from './refusal';
import { costUsdMicros, isPricedModel, ZERO_USAGE } from './usage';
import type { Charger, CreditRefusal, GatewayLogEntry, GatewayOptions, ReportedUsage } from './types';

const MESSAGES = '/v1/messages';
const COUNT_TOKENS = '/v1/messages/count_tokens';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const DROP_FROM_REQUEST = new Set([...HOP_BY_HOP, 'host', 'content-length', 'expect', 'x-api-key', 'authorization', 'accept-encoding']);
const DROP_FROM_REPLY = new Set(HOP_BY_HOP);

const TOKEN_PREFIX = 'vfrun_';
const MiB = 1024 * 1024;

interface Run { creatorId: string; projectId: string }

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const clip = (s: string | undefined | null, n = 200) => (s == null ? null : s.slice(0, n));

/** Header values from a raw list by lower-case name. */
function rawGet(raw: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name) out.push(raw[i + 1]);
  return out;
}

/** The raw list without the dropped names and without any name the Connection header lists. */
function filterRaw(raw: string[], drop: Set<string>): string[] {
  const named = new Set(rawGet(raw, 'connection').flatMap((v) => v.split(',').map((s) => s.trim().toLowerCase())).filter(Boolean));
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const n = raw[i].toLowerCase();
    if (!drop.has(n) && !named.has(n)) out.push(raw[i], raw[i + 1]);
  }
  return out;
}

export interface Gateway {
  /** Starts listening. Returns the address to give the agent as ANTHROPIC_BASE_URL. */
  listen(port?: number, host?: string): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
  /** A fresh, unguessable credential for one run of the agent, tied to its creator and project (REQ-TECH-73). */
  issueRunCredential(run: { creatorId: string; projectId: string }): string;
  /** Revokes a run's credential; later requests with it are refused. Harmless if already ended. */
  endRun(token: string): void;
  /**
   * The environment for the agent's process: `base` without the provider's key (and without any variable holding
   * it), ANTHROPIC_BASE_URL set to the gateway and ANTHROPIC_API_KEY set to the run credential (REQ-TECH-69;
   * docs/evidence/agent-sdk.md section 4). Pass it as the SDK's `options.env`, which replaces the environment.
   */
  agentEnvironment(token: string, base?: Record<string, string | undefined>): Record<string, string>;
  /** Resolves when every request received so far has been answered and its call closed or abandoned. */
  settled(): Promise<void>;
  /** The request handler, for mounting in another server. */
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
}

export function createGateway(options: GatewayOptions): Gateway {
  return new ModelGateway(options);
}

class ModelGateway implements Gateway {
  readonly #key: string;
  readonly #upstream: URL;
  readonly #charger: Charger;
  readonly #prices: Record<string, PriceEntry>;
  readonly #refusal: () => CreditRefusal;
  readonly #log: (e: GatewayLogEntry) => void;
  readonly #maxRequest: number;
  readonly #maxReplyCopy: number;
  readonly #publicUrl: string | undefined;
  readonly #runs = new Map<string, Run>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #sockets = new Set<Socket>();
  readonly #agent: http.Agent;
  #server: http.Server | null = null;
  #url: string | null = null;

  constructor(o: GatewayOptions) {
    if (typeof o.providerApiKey !== 'string' || o.providerApiKey === '') throw new Error('gateway: providerApiKey is required');
    const up = new URL(o.upstreamBaseUrl);
    if (up.protocol !== 'http:' && up.protocol !== 'https:') throw new Error('gateway: upstreamBaseUrl must be http or https');
    if (up.search || up.hash) throw new Error('gateway: upstreamBaseUrl must not carry a query or fragment');
    this.#key = o.providerApiKey;
    this.#upstream = up;
    this.#charger = o.charger;
    this.#prices = o.priceTable ?? loadPriceTable();
    this.#refusal = o.creditRefusal ?? defaultCreditRefusal;
    const log = o.log ?? (() => {});
    this.#log = (e) => { try { log(e); } catch { /* a logger's fault is not the request's */ } };
    this.#maxRequest = o.maxRequestBytes ?? 64 * MiB;
    this.#maxReplyCopy = o.maxReplyCopyBytes ?? 64 * MiB;
    this.#publicUrl = o.publicUrl;
    this.#agent = up.protocol === 'https:' ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
    this.handler = (req, res) => this.#track(this.#handle(req, res));
  }

  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  // -------------------------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------------------------

  async listen(port = 0, host = '127.0.0.1') {
    if (this.#server) throw new Error('gateway: already listening');
    const server = http.createServer(this.handler);
    server.on('connection', (s) => { this.#sockets.add(s); s.on('close', () => this.#sockets.delete(s)); });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
    this.#server = server;
    const a = server.address() as AddressInfo;
    const h = a.family === 'IPv6' ? `[${a.address}]` : a.address;
    this.#url = `http://${h}:${a.port}`;
    return { url: this.#url, port: a.port };
  }

  async close() {
    const s = this.#server;
    this.#server = null;
    if (s) {
      const closed = new Promise<void>((r) => s.close(() => r()));
      for (const sock of this.#sockets) sock.destroy();
      await closed;
    }
    await this.settled();
    this.#agent.destroy();
  }

  async settled() {
    while (this.#inflight.size) await Promise.allSettled([...this.#inflight]);
  }

  #track(p: Promise<void>) {
    const t = p.catch((e: unknown) => this.#log({ level: 'error', event: 'gateway.fault', reason: e instanceof Error ? e.message.slice(0, 200) : 'unknown' }));
    this.#inflight.add(t);
    void t.finally(() => this.#inflight.delete(t));
  }

  // -------------------------------------------------------------------------------------------
  // Run credentials (REQ-TECH-73)
  // -------------------------------------------------------------------------------------------

  issueRunCredential(run: { creatorId: string; projectId: string }): string {
    if (typeof run?.creatorId !== 'string' || run.creatorId === '') throw new Error('gateway: a run needs a creatorId');
    if (typeof run?.projectId !== 'string' || run.projectId === '') throw new Error('gateway: a run needs a projectId');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    this.#runs.set(hashToken(token), { creatorId: run.creatorId, projectId: run.projectId });
    return token;
  }

  endRun(token: string) {
    if (typeof token === 'string') this.#runs.delete(hashToken(token));
  }

  #runOf(token: string): Run | null {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    return this.#runs.get(hashToken(token)) ?? null;
  }

  /** The one run every credential the request carries names; null if none, any is invalid, or they disagree. */
  #authenticate(raw: string[]): Run | null {
    const presented: string[] = [];
    for (const v of rawGet(raw, 'x-api-key')) presented.push(v.trim());
    for (const v of rawGet(raw, 'authorization')) {
      const m = /^bearer[ \t]+(\S+)[ \t]*$/i.exec(v);
      if (!m) return null;
      presented.push(m[1]);
    }
    if (!presented.length) return null;
    const distinct = new Set(presented);
    if (distinct.size !== 1) return null;
    return this.#runOf(presented[0]);
  }

  agentEnvironment(token: string, base: Record<string, string | undefined> = {}): Record<string, string> {
    if (!this.#runOf(token)) throw new Error('gateway: not a live run credential');
    const url = this.#publicUrl ?? this.#url;
    if (!url) throw new Error('gateway: not listening and no publicUrl given');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) {
      if (v === undefined) continue;
      if (k === 'ANTHROPIC_API_KEY' || k === 'ANTHROPIC_AUTH_TOKEN' || k === 'ANTHROPIC_BASE_URL') continue;
      if (v.includes(this.#key)) continue;
      env[k] = v;
    }
    env.ANTHROPIC_BASE_URL = url;
    env.ANTHROPIC_API_KEY = token;
    return env;
  }

  // -------------------------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------------------------

  #reply(res: http.ServerResponse, r: CreditRefusal) {
    if (res.headersSent || res.destroyed) return;
    const body = Buffer.from(r.body);
    res.writeHead(r.status, { ...r.headers, 'content-length': String(body.length) });
    res.end(body);
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let pathname: string;
    let search: string;
    try {
      const u = new URL(req.url ?? '/', 'http://gateway.invalid');
      pathname = u.pathname;
      search = u.search;
    } catch {
      req.resume();
      return this.#reply(res, gatewayError(400, 'invalid_request_error', 'malformed request target', false));
    }

    const run = this.#authenticate(req.rawHeaders);
    if (!run) {
      req.resume();
      this.#log({ level: 'warn', event: 'request.refused', path: pathname, status: 401, reason: 'no valid run credential' });
      return this.#reply(res, gatewayError(401, 'authentication_error', 'no valid run credential', false));
    }
    if (pathname !== MESSAGES && pathname !== COUNT_TOKENS) {
      req.resume();
      return this.#reply(res, gatewayError(404, 'not_found_error', 'only POST /v1/messages and /v1/messages/count_tokens are served', false));
    }
    if (req.method !== 'POST') {
      req.resume();
      return this.#reply(res, gatewayError(405, 'invalid_request_error', 'only POST is served', false));
    }

    const body = await this.#readBody(req);
    if (body === 'too-large') return this.#reply(res, gatewayError(413, 'request_too_large', 'the request body is too large', false));
    if (body === 'aborted') return;

    if (pathname === COUNT_TOKENS) {
      this.#log({ level: 'info', event: 'count_tokens.forwarded', creatorId: run.creatorId, projectId: run.projectId });
      return this.#forward(req, res, pathname + search, body, null);
    }

    let model: unknown;
    try { model = (JSON.parse(body.toString('utf8')) as { model?: unknown })?.model; } catch { model = undefined; }
    if (typeof model !== 'string' || model === '') {
      return this.#reply(res, gatewayError(400, 'invalid_request_error', 'the request body must be a JSON object with a model', false));
    }
    if (!isPricedModel(model, this.#prices)) {
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: 'model not in the price table' });
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `model ${JSON.stringify(model.slice(0, 100))} has no price, so a call to it cannot be charged`, false));
    }

    let allowed: boolean;
    try { allowed = await this.#charger.canSpend(run.creatorId); } catch (e) {
      this.#log({ level: 'error', event: 'balance.unreadable', creatorId: run.creatorId, projectId: run.projectId, reason: errText(e) });
      return this.#reply(res, gatewayError(503, 'api_error', 'the credit balance could not be read', null));
    }
    if (!allowed) {
      this.#log({ level: 'info', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model, reason: 'credit balance exhausted' });
      return this.#reply(res, this.#refusal());
    }

    const callId = randomUUID();
    try { await this.#charger.openCall({ callId, creatorId: run.creatorId, projectId: run.projectId, model }); } catch (e) {
      this.#log({ level: 'error', event: 'call.open_failed', callId, creatorId: run.creatorId, projectId: run.projectId, model, reason: errText(e) });
      return this.#reply(res, gatewayError(503, 'api_error', 'the call could not be recorded', null));
    }
    this.#log({
      level: 'info', event: 'call.opened', callId, creatorId: run.creatorId, projectId: run.projectId, model,
      clientSessionId: clip(rawGet(req.rawHeaders, 'x-claude-code-session-id')[0]),
      clientAgentId: clip(rawGet(req.rawHeaders, 'x-claude-code-agent-id')[0]),
    });
    return this.#forward(req, res, pathname + search, body, { callId, run, model, started: Date.now() });
  }

  #readBody(req: http.IncomingMessage): Promise<Buffer | 'too-large' | 'aborted'> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (v: Buffer | 'too-large' | 'aborted') => { if (!done) { done = true; resolve(v); } };
      req.on('data', (c: Buffer) => {
        if (done) return;
        size += c.length;
        if (size > this.#maxRequest) { finish('too-large'); req.resume(); return; }
        chunks.push(c);
      });
      req.on('end', () => finish(Buffer.concat(chunks)));
      req.on('error', () => finish('aborted'));
      req.on('close', () => { if (!req.complete) finish('aborted'); });
    });
  }

  /**
   * Forwards the request and passes the reply on as it arrives. With a call (a /v1/messages request), measures a
   * copy and closes or abandons the call; resolves only once that is done.
   */
  #forward(req: http.IncomingMessage, res: http.ServerResponse, pathAndQuery: string, body: Buffer,
    call: { callId: string; run: Run; model: string; started: number } | null): Promise<void> {
    const up = this.#upstream;
    const headers = ['Host', up.host, ...filterRaw(req.rawHeaders, DROP_FROM_REQUEST), 'x-api-key', this.#key, 'accept-encoding', 'identity', 'content-length', String(body.length)];
    const basePath = up.pathname.replace(/\/+$/, '');
    const mod = up.protocol === 'https:' ? https : http;

    return new Promise<void>((resolve) => {
      let ended = false; // once: the call's fate is decided
      let meter: ReplyMeter | null = null;
      let status = 0;
      let requestId: string | null = null;

      const cut = (reason: string) => {
        if (ended) return;
        ended = true;
        meter?.discard();
        upReq.destroy();
        if (!res.headersSent) this.#reply(res, gatewayError(502, 'api_error', 'the model provider could not be reached', null));
        else res.destroy();
        if (!call) return resolve();
        void this.#abandon(call, reason).finally(resolve);
      };

      const complete = () => {
        if (ended) return;
        ended = true;
        if (!call || !meter) return resolve();
        void meter.finish().then((m) => this.#settle(call, status, requestId, m)).finally(resolve);
      };

      const upReq = mod.request({
        protocol: up.protocol, hostname: up.hostname.replace(/^\[|\]$/g, ''), port: up.port || undefined,
        method: 'POST', path: basePath + pathAndQuery, headers, agent: this.#agent,
      });

      upReq.on('response', (upRes) => {
        status = upRes.statusCode ?? 0;
        requestId = rawGet(upRes.rawHeaders, 'request-id')[0] ?? null;
        if (call) {
          const ctype = rawGet(upRes.rawHeaders, 'content-type')[0] ?? '';
          meter = new ReplyMeter({ sse: /^text\/event-stream\b/i.test(ctype.trim()), contentEncoding: rawGet(upRes.rawHeaders, 'content-encoding').join(','), maxCopyBytes: this.#maxReplyCopy });
        }
        if (res.destroyed) return cut('the client disconnected before the reply was read to its end');
        res.sendDate = false;
        res.writeHead(status, upRes.statusMessage, filterRaw(upRes.rawHeaders, DROP_FROM_REPLY));
        res.flushHeaders();
        upRes.on('data', (chunk: Buffer) => {
          if (ended) return;
          meter?.push(chunk);
          if (!res.write(chunk)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
        });
        upRes.on('end', () => {
          if (ended) return;
          res.end(() => complete());
        });
        upRes.on('error', () => {});
        upRes.on('close', () => { if (!upRes.complete) cut('the provider connection dropped before the reply ended'); });
      });
      upReq.on('error', (e) => cut(res.headersSent ? 'the provider connection failed mid-reply' : `the provider could not be reached (${(e as NodeJS.ErrnoException).code ?? 'error'})`));
      res.on('close', () => { if (!res.writableFinished) cut('the client disconnected before the reply was read to its end'); });
      upReq.end(body);
    });
  }

  async #settle(call: { callId: string; run: Run; model: string; started: number }, status: number, providerRequestId: string | null, m: Measured) {
    const ok = status >= 200 && status < 300;
    const ids = { callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, status, providerRequestId };
    if (m.kind === 'usage') {
      if (m.unknownFields.length) this.#log({ level: 'warn', event: 'usage.unknown_fields', ...ids, reason: `fields not priced: ${m.unknownFields.join(', ').slice(0, 200)}` });
      if (m.usage.model !== call.model) this.#log({ level: 'warn', event: 'usage.model_differs', ...ids, model: clip(m.usage.model, 100)!, reason: `requested ${call.model}; priced as the reply's model` });
      const c = costUsdMicros(m.usage, this.#prices);
      if (!c.ok) return this.#abandon(call, `${c.reason}; reported usage ${usageSummary(m.usage)}`);
      return this.#close(call, c.costUsdMicros, m.usage, providerRequestId, status);
    }
    if (m.kind === 'absent' || m.kind === 'invalid') {
      if (ok) return this.#abandon(call, m.kind === 'absent' ? 'the reply carries no usage' : m.reason);
      return this.#close(call, 0, ZERO_USAGE(call.model), providerRequestId, status); // an error reply with no usage
    }
    return this.#abandon(call, m.reason);
  }

  async #close(call: { callId: string; run: Run; model: string; started: number }, cost: number, usage: ReportedUsage, providerRequestId: string | null, status: number) {
    try {
      await this.#charger.closeCall({ callId: call.callId, costUsdMicros: cost, usage, providerRequestId, confirmed: true });
      this.#log({ level: 'info', event: 'call.closed', callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, model: usage.model, status, costUsdMicros: cost, providerRequestId, ms: Date.now() - call.started });
    } catch (e) {
      this.#log({ level: 'error', event: 'call.close_failed', callId: call.callId, creatorId: call.run.creatorId, costUsdMicros: cost, providerRequestId, reason: errText(e) });
    }
  }

  async #abandon(call: { callId: string; run: Run; model: string; started: number }, reason: string) {
    try {
      await this.#charger.abandonCall({ callId: call.callId, reason });
      this.#log({ level: 'warn', event: 'call.abandoned', callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, model: call.model, reason, ms: Date.now() - call.started });
    } catch (e) {
      this.#log({ level: 'error', event: 'call.abandon_failed', callId: call.callId, creatorId: call.run.creatorId, reason: `${reason}; ${errText(e)}` });
    }
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

const usageSummary = (u: ReportedUsage) => JSON.stringify(u);
