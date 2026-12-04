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
import fs from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { loadPriceTable, type PriceEntry } from '../agent/prices';
import { ReplyMeter, type Measured } from './meter';
import { defaultCreditRefusal, gatewayError } from './refusal';
import { isPricedModel, priceReading, unpriceableRequest, ZERO_USAGE } from './usage';
import { MAX_JSON_DEPTH, MAX_JSON_VALUES, scanJson } from './json';
import type { CallKind, Charger, CloseCall, CreditRefusal, GatewayLogEntry, GatewayOptions, MeasuredCall, ReportedUsage } from './types';

const MESSAGES = '/v1/messages';
const COUNT_TOKENS = '/v1/messages/count_tokens';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const DROP_FROM_REQUEST = new Set([...HOP_BY_HOP, 'host', 'content-length', 'expect', 'x-api-key', 'authorization', 'accept-encoding']);
const DROP_FROM_REPLY = new Set(HOP_BY_HOP);

const TOKEN_PREFIX = 'vfrun_';
const MiB = 1024 * 1024;
/** The SDK's reachability check (docs/research/agent-sdk-gateway-probe-2026-12-04.md, 1a): answered quietly. */
const HELLO = '/api/hello';

interface Run { creatorId: string; projectId: string; runId: string; kind?: CallKind }
interface Call { callId: string; run: Run; model: string; started: number }

/** A client connection the gateway is writing a reply to, and what it holds for it (G3-2). */
interface Holder {
  creatorId: string;
  /** Bytes written to this client and not yet taken by it, as last counted. */
  held: number;
  res: http.ServerResponse;
  /** Drops the connection (the reply is still read to its end and charged). */
  drop(why: string): void;
  /** Starts the client's write deadline (clientStallMs), if not running. */
  arm(): void;
}

/** A measured settlement the Charger could not take yet (C3-1): kept in memory, retried, and spilled to a file. */
interface Pending {
  close: CloseCall;
  creatorId: string;
  projectId: string;
  since: number;
  tries: number;
  nextAt: number;
}

/** One line of the spill file. */
interface SpillLine { v: 1; at: string; creatorId: string; projectId: string; close: CloseCall }

/**
 * Variables kept from the `base` environment given to agentEnvironment: what a process needs to run, nothing that
 * routes model traffic or carries a credential. Everything else must be passed explicitly (`extra`).
 */
const ENV_ALLOWED = new Set(['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'USER', 'LOGNAME', 'SHELL', 'TERM']);
const envAllowed = (k: string) => ENV_ALLOWED.has(k) || /^LC_[A-Z_]+$/.test(k);
/**
 * Never passed to the agent, even explicitly: another route for model traffic or another credential the SDK or its
 * CLI could use instead of the gateway (docs/evidence/agent-sdk.md section 4: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY,
 * ANTHROPIC_AUTH_TOKEN, ANTHROPIC_CUSTOM_HEADERS; and the cloud providers' routes, proxies and TLS overrides).
 */
const ENV_FORBIDDEN = [
  /^ANTHROPIC_/i, /^CLAUDE_CODE_USE_/i, /^CLAUDE_CODE_SKIP_.*AUTH/i, /^CLAUDE_CODE_OAUTH/i, /^CLAUDE_CODE_API_KEY/i,
  /^CLAUDE_CODE_CLIENT_(CERT|KEY)/i, /^AWS_/i, /^GOOGLE_/i, /^GCLOUD_/i, /^CLOUDSDK_/i, /^AZURE_/i, /^VERTEX_/i,
  /^(HTTP|HTTPS|ALL|NO|FTP)_PROXY$/i, /^NODE_TLS_/i, /^NODE_EXTRA_CA_CERTS$/i, /^SSL_CERT_/i, /^NODE_OPTIONS$/i,
  // The third report's RISK: the SDK's binary holds other names that look like routes (CLAUDE_CODE_API_BASE_URL,
  // CLAUDE_CODE_HTTPS_PROXY, CLAUDE_CODE_PROXY_URL, GLOBAL_AGENT_HTTPS_PROXY, NODE_USE_ENV_PROXY). What each does was not
  // measured, so any name holding PROXY or ending in a BASE_URL word is refused, whatever its prefix (not DATABASE_URL).
  /PROXY/i, /(^|_)BASE_URL$/i,
];
const envForbidden = (k: string) => ENV_FORBIDDEN.some((r) => r.test(k));
/**
 * Names that look like a secret, refused in `extra` (risk d): *_KEY, *_TOKEN, *_SECRET, anything with PASSWORD. Not a
 * guarantee: what else `extra` holds is the caller's responsibility (a database address, a key encoded).
 */
const ENV_SECRET_NAME = /(_KEY|_TOKEN|_SECRET)$|PASSWORD/i;
/** Set on every agent environment, and not overridable (the probe, section 7 and "What this means"). */
const ENV_FORCED = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as const;

/** Strict: throws on any byte sequence that is not UTF-8 (an overlong form, a lone continuation byte, a surrogate). */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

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
  /**
   * Stops taking connections, refuses new requests on open ones (503), and lets every call in flight finish and be
   * charged; resolves when all are settled. A call still running after `graceMs` (default: the closeGraceMs option,
   * 30 s) is cut and abandoned (raised). Each call is also bounded by providerStallMs and providerMaxMs.
   */
  close(opts?: { graceMs?: number }): Promise<void>;
  /**
   * A fresh, unguessable credential for one run of the agent, tied to its creator and project (REQ-TECH-73). `runId`
   * names the run in the call records (default: a fresh UUID). `kind` (`model` or `screening`) is what the run's calls
   * are charged as; it is passed to the Charger's openCall when given (absent: the Charger's default, `model`).
   */
  issueRunCredential(run: { creatorId: string; projectId: string; runId?: string; kind?: CallKind }): string;
  /** Revokes a run's credential; later requests with it are refused. Harmless if already ended. */
  endRun(token: string): void;
  /**
   * The whole environment for the agent's process (REQ-TECH-69; docs/evidence/agent-sdk.md section 4). Pass it as the
   * SDK's `options.env`, which replaces the environment. Built from an allow-list, not from `base` less a few names:
   *   - from `base` (usually process.env), only PATH, HOME, LANG, LANGUAGE, LC_*, TZ, TMPDIR, TMP, TEMP, USER,
   *     LOGNAME, SHELL, TERM;
   *   - `extra`, what the caller passes on purpose (CLAUDE_CONFIG_DIR, say). A name that is another route or
   *     credential (ANTHROPIC_*, CLAUDE_CODE_USE_*, AWS_*, GOOGLE_*, proxies, TLS overrides, NODE_OPTIONS: see
   *     ENV_FORBIDDEN) throws, as does any value holding the provider's key;
   *   - then ANTHROPIC_BASE_URL (the gateway), ANTHROPIC_API_KEY (the run credential),
   *     CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 and CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, which nothing overrides.
   * A `base` value holding the provider's key is dropped.
   */
  agentEnvironment(token: string, base?: Record<string, string | undefined>, extra?: Record<string, string | undefined>): Record<string, string>;
  /** Resolves when every request received so far has been answered and its call closed or abandoned. */
  settled(): Promise<void>;
  /**
   * What the gateway holds for clients that read slowly (F1): bytes written to clients and not yet taken by them, now
   * and at the most, and how many clients were dropped for reading too slowly.
   */
  stats(): { clientBufferedBytes: number; peakClientBufferedBytes: number; droppedClients: number; stalledClients: number; pendingSettlements: number; faults: number };
  /**
   * C3-1, the start-up step: settles (closeCall) every settlement in the spill file, and keeps in the file only those
   * that still fail. Safe to run again: closeCall is idempotent for the same settlement. Without a spill file, does
   * nothing.
   */
  replaySpill(): Promise<{ replayed: number; failed: number; dropped: number }>;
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
  readonly #stallMs: number;
  readonly #maxMs: number;
  readonly #closeDelays: number[];
  readonly #clientMax: number;
  readonly #clientTotalMax: number;
  readonly #closeGraceMs: number;
  readonly #creatorMax: number;
  readonly #clientStallMs: number;
  readonly #maxDepth: number;
  readonly #maxValues: number;
  readonly #pendingRetryMs: number;
  readonly #spillFile: string | undefined;
  #closing = false;
  #buffered = 0;
  #peakBuffered = 0;
  #dropped = 0;
  #stalled = 0;
  #faults = 0;
  /** G3-2: what each creator's connections hold together, and the connections themselves. */
  readonly #heldBy = new Map<string, number>();
  readonly #holders = new Map<string, Set<Holder>>();
  /** C3-1: settlements the Charger could not take yet, by call id. */
  readonly #pending = new Map<string, Pending>();
  #pendingTimer: NodeJS.Timeout | null = null;
  #pendingRunning: Promise<void> | null = null;
  readonly #runs = new Map<string, Run>();
  /** Every forward still running, by the function that ends it (close() ends them all). */
  readonly #forwards = new Set<(reason: string) => void>();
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
    const ms = (v: number | undefined, d: number, what: string) => {
      if (v === undefined) return d;
      if (!Number.isSafeInteger(v) || v < 1) throw new Error(`gateway: ${what} must be a whole number of milliseconds, at least 1`);
      return v;
    };
    this.#stallMs = ms(o.providerStallMs, 10 * 60_000, 'providerStallMs');
    this.#maxMs = ms(o.providerMaxMs, 60 * 60_000, 'providerMaxMs');
    this.#closeDelays = (o.closeRetryDelaysMs ?? [100, 500, 2000]).map((d) => ms(d, 0, 'closeRetryDelaysMs'));
    this.#clientMax = ms(o.clientBufferBytes, 8 * MiB, 'clientBufferBytes');
    this.#clientTotalMax = ms(o.clientBufferTotalBytes, 256 * MiB, 'clientBufferTotalBytes');
    this.#closeGraceMs = ms(o.closeGraceMs, 30_000, 'closeGraceMs');
    this.#creatorMax = ms(o.clientBufferCreatorBytes, Math.min(64 * MiB, this.#clientTotalMax), 'clientBufferCreatorBytes');
    this.#clientStallMs = ms(o.clientStallMs, 120_000, 'clientStallMs');
    this.#maxDepth = ms(o.maxJsonDepth, MAX_JSON_DEPTH, 'maxJsonDepth');
    this.#maxValues = ms(o.maxJsonValues, MAX_JSON_VALUES, 'maxJsonValues');
    this.#pendingRetryMs = ms(o.pendingRetryMs, 15 * 60_000, 'pendingRetryMs');
    if (o.spillFile !== undefined && (typeof o.spillFile !== 'string' || o.spillFile === '')) throw new Error('gateway: spillFile must be a path');
    this.#spillFile = o.spillFile;
    this.#agent = up.protocol === 'https:' ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
    // The last line of defence (G3-1): nothing one request does may take the process down. Every callback the gateway
    // registers for a request runs inside #guard, and the handler's promise is caught here: a fault is logged
    // (gateway.fault), answered 500 if nothing was sent yet, and the request's call is settled by its own paths.
    this.handler = (req, res) => {
      try { this.#track(this.#handle(req, res), res); } catch (e) { this.#fault(e, res); }
    };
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

  async close(opts: { graceMs?: number } = {}) {
    // Risk (c): calls in flight are let finish and charged, within the grace period; only then are they cut.
    this.#closing = true;
    const s = this.#server;
    this.#server = null;
    const closed = s ? new Promise<void>((r) => s.close(() => r())) : Promise.resolve();
    s?.closeIdleConnections();
    const grace = opts.graceMs ?? this.#closeGraceMs;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      this.settled().then(() => false),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(true), grace); }),
    ]);
    clearTimeout(timer);
    if (timedOut) for (const end of [...this.#forwards]) end(`the gateway was shut down before the reply ended (after a grace of ${grace} ms)`);
    await this.settled();
    // C3-1: settlements still waiting for the Charger get one last try; what still fails stays in the spill file.
    await this.#flushPending(true);
    for (const sock of this.#sockets) sock.destroy();
    await closed;
    this.#agent.destroy();
  }

  stats() {
    return {
      clientBufferedBytes: this.#buffered, peakClientBufferedBytes: this.#peakBuffered, droppedClients: this.#dropped,
      stalledClients: this.#stalled, pendingSettlements: this.#pending.size, faults: this.#faults,
    };
  }

  async settled() {
    while (this.#inflight.size) await Promise.allSettled([...this.#inflight]);
  }

  #track(p: Promise<void>, res?: http.ServerResponse) {
    const t = p.catch((e: unknown) => this.#fault(e, res));
    this.#inflight.add(t);
    void t.finally(() => this.#inflight.delete(t));
  }

  /** A fault in handling one request: logged, answered 500 if nothing was sent yet; never thrown on. */
  #fault(e: unknown, res?: http.ServerResponse) {
    this.#faults++;
    this.#log({ level: 'error', event: 'gateway.fault', reason: e instanceof Error ? e.message.slice(0, 200) : 'unknown' });
    try {
      if (res && !res.headersSent && !res.destroyed) this.#reply(res, gatewayError(500, 'api_error', 'the gateway failed on this request', null));
      else if (res && !res.writableFinished) res.destroy();
    } catch { /* the reply itself failed: nothing more to do for this request */ }
  }

  /** Runs a callback of one request's handling; a throw is that request's fault, never the process's (G3-1). */
  #guard<A extends unknown[]>(fn: (...a: A) => void, onFault?: (e: unknown) => void): (...a: A) => void {
    return (...a: A) => {
      try { fn(...a); } catch (e) {
        this.#fault(e);
        try { onFault?.(e); } catch { /* already a fault */ }
      }
    };
  }

  // -------------------------------------------------------------------------------------------
  // Run credentials (REQ-TECH-73)
  // -------------------------------------------------------------------------------------------

  issueRunCredential(run: { creatorId: string; projectId: string; runId?: string; kind?: CallKind }): string {
    if (typeof run?.creatorId !== 'string' || run.creatorId === '') throw new Error('gateway: a run needs a creatorId');
    if (typeof run?.projectId !== 'string' || run.projectId === '') throw new Error('gateway: a run needs a projectId');
    if (run.runId !== undefined && (typeof run.runId !== 'string' || run.runId === '' || run.runId.length > 200)) throw new Error('gateway: a runId must be a non-empty string of at most 200 characters');
    if (run.kind !== undefined && run.kind !== 'model' && run.kind !== 'screening') throw new Error('gateway: a run\'s kind is model or screening');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const r: Run = { creatorId: run.creatorId, projectId: run.projectId, runId: run.runId ?? randomUUID() };
    if (run.kind !== undefined) r.kind = run.kind;
    this.#runs.set(hashToken(token), r);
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

  agentEnvironment(token: string, base: Record<string, string | undefined> = {}, extra: Record<string, string | undefined> = {}): Record<string, string> {
    if (!this.#runOf(token)) throw new Error('gateway: not a live run credential');
    const url = this.#publicUrl ?? this.#url;
    if (!url) throw new Error('gateway: not listening and no publicUrl given');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) {
      if (v === undefined || !envAllowed(k) || envForbidden(k) || v.includes(this.#key)) continue;
      env[k] = v;
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) continue;
      if (envForbidden(k) || k in ENV_FORCED) throw new Error(`gateway: ${k} cannot be given to the agent: it is another route or credential for model calls, or set by the gateway`);
      if (ENV_SECRET_NAME.test(k)) throw new Error(`gateway: ${k} looks like a secret (*_KEY, *_TOKEN, *_SECRET, *PASSWORD*) and is not given to the agent`);
      if (typeof v !== 'string') throw new Error(`gateway: ${k} must be a string`);
      if (v.includes(this.#key)) throw new Error(`gateway: ${k} holds the provider's key`);
      env[k] = v;
    }
    Object.assign(env, ENV_FORCED);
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
    // Whether the client has gone: the connection closed before the reply was finished.
    const client = { gone: false };
    res.once('close', () => { if (!res.writableFinished) client.gone = true; });
    // A write to a connection that has gone is reported here, never thrown at the process.
    res.on('error', () => { client.gone = true; });
    req.on('error', () => {});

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

    // The SDK's reachability check carries no credential (the probe, 1a). Answered quietly; nothing forwarded.
    if (pathname === HELLO && (req.method === 'HEAD' || req.method === 'GET')) {
      req.resume();
      res.writeHead(200, { 'content-length': '0' });
      res.end();
      return;
    }

    if (this.#closing) {
      req.resume();
      return this.#reply(res, { ...gatewayError(503, 'api_error', 'the gateway is shutting down; try again', true), headers: { 'content-type': 'application/json', 'x-should-retry': 'true', connection: 'close' } });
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
      return this.#forward(req, res, client, pathname + search, body, null, run.creatorId);
    }

    // G3-1: the text is scanned before JSON.parse sees it, in bounded memory and time (./json.ts): too deep or too many
    // values is refused here, so no body can make the parse (or the scan) exhaust the process.
    // The third report's RISK: a body that is not valid UTF-8 is refused, since a lenient decoder at the provider could
    // read another text than the one checked here (an overlong "e" in a key read as "speed").
    let text: string;
    try { text = UTF8.decode(body); } catch {
      return this.#reply(res, gatewayError(400, 'invalid_request_error', 'the request body is not valid UTF-8; nothing was forwarded', false));
    }
    const scan = scanJson(text, { maxDepth: this.#maxDepth, maxValues: this.#maxValues });
    if (!scan.ok && scan.reason !== 'invalid') {
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, status: 400, reason: `body ${scan.detail}` });
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body is ${scan.detail}; nothing was forwarded`, false));
    }
    let parsed: unknown;
    if (scan.ok) { try { parsed = JSON.parse(text); } catch { parsed = undefined; } }
    const model = isObj(parsed) ? parsed.model : undefined;
    if (!isObj(parsed) || typeof model !== 'string' || model === '') {
      return this.#reply(res, gatewayError(400, 'invalid_request_error', 'the request body must be a JSON object with a model', false));
    }
    // The third report's RISK: every top-level key of a Messages request is printable ASCII; one that is not ("ſpeed",
    // which full Unicode case folding reads as "speed") is refused rather than judged by what a parser might fold it to.
    const odd = Object.keys(parsed).find((k) => !/^[\x20-\x7e]+$/.test(k));
    if (odd !== undefined) {
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body has a top-level key that is not printable ASCII (${JSON.stringify(odd.slice(0, 40))}); nothing was forwarded`, false));
    }
    // Risk (a): with no key given twice, the provider reads the same object the check reads (./json.ts), so the raw
    // bytes are forwarded unchanged (REQ-TECH-72).
    const dup = scan.ok ? scan.duplicate : null;
    if (dup !== null) {
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: `duplicate key ${dup}` });
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body gives the key ${JSON.stringify(dup.slice(0, 100))} more than once; nothing was forwarded`, false));
    }
    if (!isPricedModel(model, this.#prices)) {
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: 'model not in the price table' });
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `model ${JSON.stringify(model.slice(0, 100))} has no price, so a call to it cannot be charged; nothing was forwarded`, false));
    }
    // W1: a request that asks for something the gateway cannot price is never forwarded. A 400 with x-should-retry:
    // false, as for an unpriced model: such a request comes only from a misconfiguration of ours, never from a creator,
    // so it must surface as a fault (the SDK re-sends a 400 up to five times with fewer betas, each refused here at no
    // cost), not as a 402, which the host reads as "out of credits" and turns into a pause asking the creator to pay.
    const unpriceable = unpriceableRequest(parsed);
    if (unpriceable) {
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: unpriceable });
      return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request asks for something the gateway cannot price: ${unpriceable}; nothing was forwarded or charged`, false));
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
    // A client that left while the balance was read: nothing is recorded or forwarded, so nothing is billed.
    if (client.gone) {
      this.#log({ level: 'info', event: 'request.dropped', creatorId: run.creatorId, projectId: run.projectId, model, reason: 'the client disconnected before the request was forwarded' });
      return;
    }

    const callId = randomUUID();
    const open = { callId, creatorId: run.creatorId, projectId: run.projectId, runId: run.runId, model };
    try { await this.#charger.openCall(run.kind === undefined ? open : { ...open, kind: run.kind }); } catch (e) {
      this.#log({ level: 'error', event: 'call.open_failed', callId, creatorId: run.creatorId, projectId: run.projectId, model, reason: errText(e) });
      return this.#reply(res, gatewayError(503, 'api_error', 'the call could not be recorded', null));
    }
    const call: Call = { callId, run, model, started: Date.now() };
    if (client.gone) {
      // Recorded but never forwarded: settled at nothing.
      return this.#close(call, { callId, costUsdMicros: 0, usage: ZERO_USAGE(model), providerRequestId: null, confirmed: true }, 0);
    }
    this.#log({
      level: 'info', event: 'call.opened', callId, creatorId: run.creatorId, projectId: run.projectId, model,
      clientSessionId: clip(rawGet(req.rawHeaders, 'x-claude-code-session-id')[0]),
      clientAgentId: clip(rawGet(req.rawHeaders, 'x-claude-code-agent-id')[0]),
    });
    return this.#forward(req, res, client, pathname + search, body, call, run.creatorId);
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
   *
   * If the client leaves mid-reply, the provider's reply is still read to its end (REQ-PROD-58: the provider bills
   * the call whether or not the agent is still listening), measured and charged; only a count_tokens request is cut.
   * The provider is given up on, and the call abandoned, if it sends nothing for providerStallMs, if the reply has
   * not ended within providerMaxMs, or if the gateway is closed past its grace.
   *
   * F1: the provider's stream is NEVER paused for a slow client. What the client has not taken yet is held for it
   * (#hold, below), within bounds per connection, per creator and in all; past them a client is dropped (its
   * connection closed) and the reply is still read to its end, measured and charged. So the stall deadline measures
   * only the provider's silence, and the call is settled when the provider's reply ends, whatever the client does.
   */
  #forward(req: http.IncomingMessage, res: http.ServerResponse, client: { gone: boolean }, pathAndQuery: string, body: Buffer, call: Call | null, creatorId: string): Promise<void> {
    const up = this.#upstream;
    const headers = ['Host', up.host, ...filterRaw(req.rawHeaders, DROP_FROM_REQUEST), 'x-api-key', this.#key, 'accept-encoding', 'identity', 'content-length', String(body.length)];
    const basePath = up.pathname.replace(/\/+$/, '');
    const mod = up.protocol === 'https:' ? https : http;

    return new Promise<void>((resolve) => {
      let ended = false; // once: the call's fate is decided
      let meter: ReplyMeter | null = null;
      let status = 0;
      let requestId: string | null = null;
      let upRes: http.IncomingMessage | null = null;
      let upEnded = false;
      let stallTimer: NodeJS.Timeout | undefined;
      const clientGone = () => client.gone || res.destroyed;
      const g = <A extends unknown[]>(fn: (...a: A) => void) => this.#guard(fn, () => cut('the gateway failed while relaying the reply'));

      // What this client has not taken yet (F1, G3-2): counted per connection, per creator and in all.
      const holder = this.#hold(creatorId, res, call);

      const stop = (reason: string) => cut(reason);
      const done = () => { clearTimeout(stallTimer); clearTimeout(maxTimer); this.#forwards.delete(stop); };

      // The reply could not be read to its end: stop reading, tell the client if it is still there, abandon the call.
      const cut = (reason: string) => {
        if (ended) return;
        ended = true;
        done();
        try { meter?.discard(); } catch { /* the copy is dropped either way */ }
        upReq.destroy();
        try {
          if (!clientGone()) {
            if (!res.headersSent) this.#reply(res, gatewayError(502, 'api_error', 'the model provider could not be reached', null));
            else res.destroy();
          }
        } catch { res.destroy(); }
        if (!call) return resolve();
        void this.#abandon(call, reason).catch((e) => this.#fault(e)).finally(resolve);
      };

      // The reply was read to its end: measure it and settle the call. #settle never rejects (W3).
      const complete = () => {
        if (ended) return;
        ended = true;
        done();
        if (!call || !meter) return resolve();
        const m = meter;
        void m.finish().then((measured) => this.#settle(call, status, requestId, measured)).catch((e) => this.#fault(e)).finally(resolve);
      };

      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(g(() => cut(`the provider sent nothing for ${this.#stallMs} ms`)), this.#stallMs);
      };
      const maxTimer = setTimeout(g(() => cut(`the reply did not end within ${this.#maxMs} ms`)), this.#maxMs);
      this.#forwards.add(stop);

      const upReq = mod.request({
        protocol: up.protocol, hostname: up.hostname.replace(/^\[|\]$/g, ''), port: up.port || undefined,
        method: 'POST', path: basePath + pathAndQuery, headers, agent: this.#agent,
      });
      armStall();

      upReq.on('response', g((r: http.IncomingMessage) => {
        upRes = r;
        r.on('error', () => {});
        armStall();
        status = r.statusCode ?? 0;
        requestId = rawGet(r.rawHeaders, 'request-id')[0] ?? null;
        if (call) {
          const ctype = rawGet(r.rawHeaders, 'content-type')[0] ?? '';
          meter = new ReplyMeter({ sse: /^text\/event-stream\b/i.test(ctype.trim()), contentEncoding: rawGet(r.rawHeaders, 'content-encoding').join(','), maxCopyBytes: this.#maxReplyCopy });
        }
        if (clientGone()) {
          if (!call) return cut('the client disconnected before the reply was read to its end');
        } else {
          res.sendDate = false;
          const replyHeaders = filterRaw(r.rawHeaders, DROP_FROM_REPLY);
          try {
            res.writeHead(status, r.statusMessage, replyHeaders);
          } catch {
            // A status text or header Node will not write (a character it refuses): the status alone, then without the
            // headers it refuses. Found while adding the guard: before it, such a reply threw out of this listener.
            // Node keeps the refused text on res.statusMessage, so it is cleared first, or the next try refuses it again.
            res.statusMessage = '';
            try { res.writeHead(status, replyHeaders); } catch { res.statusMessage = ''; res.writeHead(status); }
          }
          res.flushHeaders();
        }
        r.on('data', g((chunk: Buffer) => {
          if (ended) return;
          armStall();
          meter?.push(chunk);
          if (clientGone()) return;
          res.write(chunk);
          this.#account(holder);
        }));
        r.on('end', g(() => {
          if (ended) return;
          upEnded = true;
          // Settled now, from the copy: a client that has not taken the end yet does not hold the charge back.
          if (!clientGone()) res.end();
          complete();
        }));
        r.on('close', g(() => { if (!r.complete) cut('the provider connection dropped before the reply ended'); }));
      }));
      upReq.on('error', g((e: Error) => cut(upRes ? 'the provider connection failed mid-reply' : `the provider could not be reached (${(e as NodeJS.ErrnoException).code ?? 'error'})`)));
      res.on('close', g(() => {
        if (res.writableFinished || ended) return;
        client.gone = true;
        if (!call) return cut('the client disconnected before the reply was read to its end');
        this.#log({ level: 'info', event: 'call.client_gone', callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, reason: 'the client disconnected; the reply is read to its end and charged' });
        if (upEnded) complete();
        else upRes?.resume();
      }));
      upReq.end(body);
    });
  }

  // -------------------------------------------------------------------------------------------
  // What is held for clients that read slowly (F1, G3-2)
  // -------------------------------------------------------------------------------------------

  /**
   * Starts counting what `res` holds for its client. The count is released at once when the connection closes, is
   * dropped, or has handed every byte to the client; a client with bytes waiting that takes none of them for
   * clientStallMs is dropped.
   */
  #hold(creatorId: string, res: http.ServerResponse, call: Call | null): Holder {
    let stallTimer: NodeJS.Timeout | null = null;
    let released = false;
    let sentAtArm = 0;
    const sent = () => res.socket?.bytesWritten ?? 0;
    const release = () => {
      if (released) return;
      released = true;
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      this.#setHeld(h, 0);
      const set = this.#holders.get(creatorId);
      set?.delete(h);
      if (set && set.size === 0) this.#holders.delete(creatorId);
    };
    const h: Holder = {
      creatorId,
      held: 0,
      res,
      arm: () => arm(),
      drop: (why: string) => {
        if (released) return;
        this.#dropped++;
        this.#log({
          level: 'warn', event: 'call.client_dropped', callId: call?.callId, creatorId, projectId: call?.run.projectId,
          reason: `${why} (${res.writableLength} bytes waiting); dropped, the reply is still read to its end and charged`,
        });
        release();
        res.destroy();
      },
    };
    // A client that has bytes waiting and takes none of them for clientStallMs is dropped (G3-2: a write deadline).
    const check = () => {
      stallTimer = null;
      if (released) return;
      this.#setHeld(h, res.destroyed ? 0 : res.writableLength);
      if (h.held === 0) return;
      if (sent() > sentAtArm) return arm();
      this.#stalled++;
      h.drop(`the client took nothing for ${this.#clientStallMs} ms`);
    };
    const arm = () => {
      if (released || stallTimer) return;
      sentAtArm = sent();
      stallTimer = setTimeout(this.#guard(check), this.#clientStallMs);
      stallTimer.unref?.();
    };
    let set = this.#holders.get(creatorId);
    if (!set) this.#holders.set(creatorId, (set = new Set()));
    set.add(h);
    res.on('drain', this.#guard(() => this.#account(h)));
    res.once('finish', release);
    res.once('close', release);
    return h;
  }

  #setHeld(h: Holder, now: number) {
    const delta = now - h.held;
    if (delta === 0) return;
    h.held = now;
    this.#buffered += delta;
    this.#heldBy.set(h.creatorId, (this.#heldBy.get(h.creatorId) ?? 0) + delta);
    if (this.#heldBy.get(h.creatorId) === 0) this.#heldBy.delete(h.creatorId);
    if (this.#buffered > this.#peakBuffered) this.#peakBuffered = this.#buffered;
  }

  /**
   * Counts what `h` holds now and enforces the bounds (G3-2): past clientBufferBytes this connection is dropped; past
   * clientBufferCreatorBytes, this creator's connection holding the most; past clientBufferTotalBytes, the connections
   * of whichever creator holds the most, one by one, until all are within the bound. A creator holding less than
   * another never loses a connection to the other's backlog.
   */
  #account(h: Holder) {
    if (h.res.destroyed) return;
    this.#setHeld(h, h.res.writableLength);
    if (h.held > 0) h.arm();
    if (h.held > this.#clientMax) return h.drop('the client did not take the reply fast enough');
    this.#evict(h.creatorId, this.#creatorMax, 'this creator\'s connections together hold more than clientBufferCreatorBytes');
    while (this.#buffered > this.#clientTotalMax) {
      let worst: string | null = null;
      let most = -1;
      for (const [c, n] of this.#heldBy) if (n > most) { most = n; worst = c; }
      if (worst === null || !this.#evict(worst, -1, 'all clients together hold more than clientBufferTotalBytes, and this creator holds the most')) break;
    }
  }

  /**
   * Drops `creatorId`'s connection holding the most while that creator holds more than `bound` (with -1: one
   * connection). Each connection's count is refreshed before it is chosen, so a client that has caught up is not
   * dropped for bytes it has taken. Returns whether anything changed.
   */
  #evict(creatorId: string, bound: number, why: string): boolean {
    let changed = false;
    const refreshed = new Set<Holder>();
    for (;;) {
      if (bound >= 0 && (this.#heldBy.get(creatorId) ?? 0) <= bound) return changed;
      let worst: Holder | null = null;
      for (const x of this.#holders.get(creatorId) ?? []) if (!worst || x.held > worst.held) worst = x;
      if (!worst || worst.held === 0) return changed;
      if (!refreshed.has(worst)) {
        refreshed.add(worst);
        const before = worst.held;
        this.#setHeld(worst, worst.res.destroyed ? 0 : worst.res.writableLength);
        if (worst.held < before) {
          changed = true;
          if (bound < 0) return true; // the caller looks at the total again
          continue;
        }
      }
      worst.drop(why);
      if (bound < 0) return true;
      changed = true;
    }
  }

  /** Settles a call from its measured reply: exactly one of #close or #abandon. Never rejects. */
  async #settle(call: Call, status: number, providerRequestId: string | null, m: Measured): Promise<void> {
    let d: { close: CloseCall } | { abandon: string };
    try { d = this.#decide(call, status, providerRequestId, m); } catch (e) {
      d = { abandon: `the reply could not be measured (${errText(e)})` };
    }
    if ('close' in d) return this.#close(call, d.close, status);
    return this.#abandon(call, d.abandon);
  }

  #decide(call: Call, status: number, providerRequestId: string | null, m: Measured): { close: CloseCall } | { abandon: string } {
    const ok = status >= 200 && status < 300;
    const ids = { callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, status, providerRequestId };
    if (m.kind === 'usage' || (m.kind === 'rejected' && m.floor)) {
      const exact = m.kind === 'usage';
      const usage = m.kind === 'usage' ? m.usage : m.floor!.usage;
      if (m.kind === 'rejected' && m.floor!.unknownFields.length) {
        this.#log({ level: 'warn', event: 'usage.unknown_fields', ...ids, reason: `fields not priced: ${m.floor!.unknownFields.join(', ').slice(0, 200)}` });
      }
      if (usage.model !== '' && usage.model !== call.model) this.#log({ level: 'warn', event: 'usage.model_differs', ...ids, model: clip(usage.model, 100)!, reason: `requested ${call.model}; priced as the reply's model if the table has it` });
      const p = priceReading(usage, call.model, this.#prices);
      if (!p.ok) return { abandon: `${p.reason}; reported usage ${usageSummary(usage)}` };
      const reasons = [exact ? null : m.reason, p.note].filter((x): x is string => !!x);
      if (!reasons.length) return { close: { callId: call.callId, costUsdMicros: p.costUsdMicros, usage: p.usage, providerRequestId, confirmed: true } };
      return { close: { callId: call.callId, costUsdMicros: p.costUsdMicros, usage: p.usage, providerRequestId, confirmed: false, unpricedReason: reasons.join('; ').slice(0, 2000) } };
    }
    if (m.kind === 'absent' || m.kind === 'invalid') {
      if (ok) return { abandon: m.kind === 'absent' ? 'the reply carries no usage' : m.reason };
      return { close: { callId: call.callId, costUsdMicros: 0, usage: ZERO_USAGE(call.model), providerRequestId, confirmed: true } }; // an error reply with no usage
    }
    return { abandon: m.reason };
  }

  /**
   * closeCall, retried after each of closeRetryDelaysMs when it throws (W2). If every try fails, the call is
   * abandoned with what was measured in `measured`, so the cost is never only in a log line.
   */
  async #close(call: Call, c: CloseCall, status: number): Promise<void> {
    const ids = { callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId };
    let last = '';
    let tries = 0;
    for (;;) {
      tries++;
      try {
        await this.#charger.closeCall(c);
        if (c.confirmed) this.#log({ level: 'info', event: 'call.closed', ...ids, model: c.usage.model, status, costUsdMicros: c.costUsdMicros, providerRequestId: c.providerRequestId, ms: Date.now() - call.started });
        else this.#log({ level: 'warn', event: 'call.closed_floor', ...ids, model: c.usage.model, status, costUsdMicros: c.costUsdMicros, providerRequestId: c.providerRequestId, reason: c.unpricedReason.slice(0, 500), ms: Date.now() - call.started });
        return;
      } catch (e) {
        last = errText(e);
        this.#log({ level: 'error', event: 'call.close_failed', ...ids, costUsdMicros: c.costUsdMicros, providerRequestId: c.providerRequestId, reason: `try ${tries}: ${last}` });
        if (tries > this.#closeDelays.length) break;
        await sleep(this.#closeDelays[tries - 1]);
      }
    }
    const measured: MeasuredCall = { costUsdMicros: c.costUsdMicros, usage: c.usage, providerRequestId: c.providerRequestId, confirmed: c.confirmed };
    if (!c.confirmed) measured.unpricedReason = c.unpricedReason;
    this.#log({ level: 'error', event: 'call.close_gave_up', ...ids, costUsdMicros: c.costUsdMicros, providerRequestId: c.providerRequestId, reason: `the deduction failed ${tries} times; abandoning with the measured cost` });
    return this.#abandon(call, `the deduction failed ${tries} times (last: ${last}); the measured cost is in the record, not deducted`, measured, c);
  }

  /**
   * abandonCall, retried like closeCall. If every try fails, the call stays open in the Charger's record; and if a
   * cost was measured, the settlement is kept (C3-1: #keepPending), so the measured cost is never lost to a database
   * that was unreachable for a while.
   */
  async #abandon(call: Call, reason: string, measured?: MeasuredCall, close?: CloseCall): Promise<void> {
    const ids = { callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId };
    let tries = 0;
    for (;;) {
      tries++;
      try {
        await this.#charger.abandonCall(measured ? { callId: call.callId, reason, measured } : { callId: call.callId, reason });
        this.#log({ level: 'warn', event: 'call.abandoned', ...ids, model: call.model, reason, costUsdMicros: measured?.costUsdMicros, ms: Date.now() - call.started });
        return;
      } catch (e) {
        this.#log({ level: 'error', event: 'call.abandon_failed', ...ids, costUsdMicros: measured?.costUsdMicros, reason: `try ${tries}: ${reason}; ${errText(e)}` });
        if (tries > this.#closeDelays.length) {
          if (close) await this.#keepPending(close, call.run.creatorId, call.run.projectId);
          return;
        }
        await sleep(this.#closeDelays[tries - 1]);
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Settlements the Charger could not take yet (C3-1)
  // -------------------------------------------------------------------------------------------

  /**
   * Keeps a measured settlement that neither closeCall nor abandonCall could record: written to the spill file at once
   * (if set), then closeCall tried again from memory with a growing pause for pendingRetryMs. Never rejects.
   */
  async #keepPending(close: CloseCall, creatorId: string, projectId: string): Promise<void> {
    const now = Date.now();
    this.#pending.set(close.callId, { close, creatorId, projectId, since: now, tries: 0, nextAt: now + 1000 });
    this.#log({ level: 'error', event: 'call.settlement_pending', callId: close.callId, creatorId, projectId, costUsdMicros: close.costUsdMicros, providerRequestId: close.providerRequestId, reason: 'the Charger could not record the measured cost; kept, and tried again' });
    if (this.#spillFile) {
      try { await this.#appendSpill([{ v: 1, at: new Date(now).toISOString(), creatorId, projectId, close }]); } catch (e) {
        this.#log({ level: 'error', event: 'call.spill_failed', callId: close.callId, creatorId, projectId, costUsdMicros: close.costUsdMicros, reason: errText(e) });
      }
    }
    this.#schedulePending();
  }

  #schedulePending() {
    if (this.#pendingTimer || !this.#pending.size) return;
    const next = Math.min(...[...this.#pending.values()].map((p) => p.nextAt));
    this.#pendingTimer = setTimeout(this.#guard(() => {
      this.#pendingTimer = null;
      void this.#flushPending(false).catch((e) => this.#fault(e)).finally(() => this.#schedulePending());
    }), Math.max(10, next - Date.now()));
    this.#pendingTimer.unref?.();
  }

  /** Tries each due settlement once (all of them when `final`); what has run out of time, or fails on `final`, is let go. */
  async #flushPending(final: boolean): Promise<void> {
    if (this.#pendingRunning) await this.#pendingRunning;
    if (final && this.#pendingTimer) { clearTimeout(this.#pendingTimer); this.#pendingTimer = null; }
    const run = (async () => {
      for (const p of [...this.#pending.values()]) {
        const now = Date.now();
        if (!final && p.nextAt > now) continue;
        p.tries++;
        const ids = { callId: p.close.callId, creatorId: p.creatorId, projectId: p.projectId, costUsdMicros: p.close.costUsdMicros, providerRequestId: p.close.providerRequestId };
        try {
          await this.#charger.closeCall(p.close);
          this.#pending.delete(p.close.callId);
          this.#log({ level: 'warn', event: 'call.closed_late', ...ids, reason: `the measured cost was recorded at try ${p.tries} from memory, ${Date.now() - p.since} ms late` });
          continue;
        } catch (e) {
          if (settledElsewhere(e)) {
            this.#pending.delete(p.close.callId);
            this.#log({ level: 'warn', event: 'call.pending_dropped', ...ids, reason: `the call is settled already: ${errText(e)}` });
            continue;
          }
          this.#log({ level: 'error', event: 'call.close_failed', ...ids, reason: `from memory, try ${p.tries}: ${errText(e)}` });
        }
        const age = Date.now() - p.since;
        if (final || age >= this.#pendingRetryMs) {
          this.#pending.delete(p.close.callId);
          this.#log({
            level: 'error', event: 'call.pending_given_up', ...ids,
            reason: this.#spillFile ? 'kept in the spill file for replaySpill()' : 'no spill file: only the open record remains (raiseOpenModelCalls)',
          });
          continue;
        }
        p.nextAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(p.tries, 6));
      }
    })();
    this.#pendingRunning = run;
    try { await run; } finally { if (this.#pendingRunning === run) this.#pendingRunning = null; }
  }

  async #appendSpill(lines: SpillLine[]): Promise<void> {
    const fh = await fs.promises.open(this.#spillFile!, 'a', 0o600);
    try {
      await fh.write(lines.map((l) => JSON.stringify(l) + '\n').join(''));
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  async replaySpill(): Promise<{ replayed: number; failed: number; dropped: number }> {
    const path = this.#spillFile;
    if (!path) return { replayed: 0, failed: 0, dropped: 0 };
    // The file is moved aside first, so lines written meanwhile (a settlement kept now) go to a fresh file and a second
    // replayer finds nothing to take twice.
    const taken = `${path}.replaying-${process.pid}-${Date.now()}`;
    try { await fs.promises.rename(path, taken); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { replayed: 0, failed: 0, dropped: 0 };
      throw e;
    }
    const text = await fs.promises.readFile(taken, 'utf8');
    const keep: SpillLine[] = [];
    let replayed = 0;
    let dropped = 0;
    const seen = new Set<string>();
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let line: SpillLine;
      try { line = JSON.parse(raw) as SpillLine; } catch { dropped++; this.#log({ level: 'error', event: 'spill.unreadable', reason: 'a spill line is not JSON; left out' }); continue; }
      const c = line?.close;
      if (!c || typeof c.callId !== 'string' || typeof c.costUsdMicros !== 'number') { dropped++; continue; }
      if (seen.has(c.callId)) continue;
      seen.add(c.callId);
      try {
        await this.#charger.closeCall(c);
        replayed++;
        this.#log({ level: 'warn', event: 'call.closed_from_spill', callId: c.callId, creatorId: line.creatorId, projectId: line.projectId, costUsdMicros: c.costUsdMicros, providerRequestId: c.providerRequestId });
      } catch (e) {
        if (settledElsewhere(e)) {
          dropped++;
          this.#log({ level: 'warn', event: 'call.pending_dropped', callId: c.callId, creatorId: line.creatorId, costUsdMicros: c.costUsdMicros, reason: `the call is settled already: ${errText(e)}` });
          continue;
        }
        keep.push(line);
        this.#log({ level: 'error', event: 'call.close_failed', callId: c.callId, creatorId: line.creatorId, costUsdMicros: c.costUsdMicros, reason: `from the spill file: ${errText(e)}` });
      }
    }
    if (keep.length) await this.#appendSpill(keep);
    await fs.promises.unlink(taken);
    return { replayed, failed: keep.length, dropped };
  }
}

/** A Charger error saying the call is settled already, or unknown: retrying the settlement cannot help. */
const settledElsewhere = (e: unknown) => {
  const code = (e as { code?: unknown })?.code;
  return code === 'already_settled' || code === 'not_found';
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const usageSummary = (u: ReportedUsage) => JSON.stringify(u);
