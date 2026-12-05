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
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { loadPriceTable, type PriceEntry } from '../agent/prices';
import { ReplyMeter, type Measured } from './meter';
import { defaultCreditRefusal, gatewayError } from './refusal';
import { isPricedModel, priceReading, readUsage, unpriceableRequest, ZERO_USAGE } from './usage';
import { MAX_JSON_DEPTH, MAX_JSON_VALUES } from './json';
import { checkBody, type BodyVerdict } from './body-check.mjs';
import { BodyCheckPool } from './body-pool';
import type { CallKind, Charger, CloseCall, CreditRefusal, GatewayAlert, GatewayLogEntry, GatewayOptions, MeasuredCall, ProviderHealth, ReportedUsage, SeenUsage } from './types';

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
interface Call { callId: string; run: Run; model: string; started: number; seen?: SeenState }

/**
 * What has been recorded of a call's usage while it streams (Charger.recordUsage): the last figure written, the latest
 * figure known, whether a write is in flight, and the timer that writes a figure held back by the pacing.
 */
interface SeenState {
  written: SeenUsage | null;
  /** The last figure a write was tried with, and when. */
  attempted: SeenUsage | null;
  writtenAt: number;
  latest: SeenUsage | null;
  requestId: string | null;
  writing: boolean;
  timer: NodeJS.Timeout | null;
  done: boolean;
  failedOnce: boolean;
}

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

/** One line of the spill file. `mac`: the keyed checksum of the rest of the line, when the gateway has a spillKey. */
interface SpillLine { v: 1; at: string; creatorId: string; projectId: string; close: CloseCall; mac?: string }

/** A body waiting for room under the per-creator and total bounds on bodies being received (G4-1). */
interface BodyWaiter { creatorId: string; bytes: number; grant(): void; cancel(): void }

/** A body received in full, and the release of the bytes it holds under those bounds (idempotent). */
interface ReadBody { body: Buffer; release(): void }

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
  /** Chaos finding 5: what the gateway saw of the provider in the last `windowMs` (default 60 s): requests, failed, slow. */
  providerHealth(windowMs?: number): ProviderHealth;
  stats(): {
    clientBufferedBytes: number; peakClientBufferedBytes: number; droppedClients: number; stalledClients: number; pendingSettlements: number; faults: number;
    /** G4-1: bytes of request bodies held now (received, or reserved for a body of a declared length), and at the most. */
    requestBodyBytes: number; peakRequestBodyBytes: number;
    /** G4-1: bodies refused 413, 429 or 408 before being read in full; bodies now waiting for room. */
    bodiesRefused: number; bodiesWaiting: number;
    /** G4-2: large bodies checked in a worker thread so far. */
    bodiesCheckedOffThread: number;
  };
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
  readonly #firstByteMs: number;
  readonly #streamStallMs: number;
  readonly #slowMs: number;
  /** Recent outcomes of requests to the provider (providerHealth): when, failed, slow. Kept for 10 minutes at most. */
  #providerSeen: { at: number; failed: boolean; slow: boolean }[] = [];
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
  readonly #spillKey: Buffer | undefined;
  readonly #bodyCreatorMax: number;
  readonly #bodyTotalMax: number;
  readonly #bodyWaitMs: number;
  readonly #bodyTimeoutMs: number;
  readonly #offThread: number;
  readonly #pool: BodyCheckPool;
  readonly #instance: string | undefined;
  readonly #seenEveryMs: number;
  readonly #seenEveryTokens: number;
  /** G4-1: bytes of request bodies held, in all and by creator; bodies waiting for room. */
  #bodyHeld = 0;
  #peakBodyHeld = 0;
  #bodiesRefused = 0;
  #offThreadChecked = 0;
  readonly #bodyHeldBy = new Map<string, number>();
  #bodyWaiters: BodyWaiter[] = [];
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
    if (!Number.isSafeInteger(this.#maxRequest) || this.#maxRequest < 1) throw new Error('gateway: maxRequestBytes must be a whole number of bytes, at least 1');
    this.#maxReplyCopy = o.maxReplyCopyBytes ?? 64 * MiB;
    this.#publicUrl = o.publicUrl;
    const ms = (v: number | undefined, d: number, what: string) => {
      if (v === undefined) return d;
      if (!Number.isSafeInteger(v) || v < 1) throw new Error(`gateway: ${what} must be a whole number of milliseconds, at least 1`);
      return v;
    };
    this.#stallMs = ms(o.providerStallMs, 10 * 60_000, 'providerStallMs');
    this.#firstByteMs = ms(o.providerFirstByteMs, 60_000, 'providerFirstByteMs');
    this.#streamStallMs = ms(o.providerStreamStallMs, 120_000, 'providerStreamStallMs');
    this.#slowMs = ms(o.providerSlowMs, 5_000, 'providerSlowMs');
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
    if (o.spillKey !== undefined && (typeof o.spillKey !== 'string' || o.spillKey.length < 32)) throw new Error('gateway: spillKey must be a secret of at least 32 characters');
    this.#spillKey = o.spillKey === undefined ? undefined : Buffer.from(o.spillKey, 'utf8');
    // G4-1: bytes of request bodies being received, per creator and in all.
    this.#bodyCreatorMax = ms(o.requestBodyCreatorBytes, Math.max(128 * MiB, this.#maxRequest), 'requestBodyCreatorBytes');
    this.#bodyTotalMax = ms(o.requestBodyTotalBytes, Math.max(256 * MiB, this.#bodyCreatorMax), 'requestBodyTotalBytes');
    if (this.#bodyCreatorMax < this.#maxRequest) throw new Error('gateway: requestBodyCreatorBytes must be at least maxRequestBytes');
    if (this.#bodyTotalMax < this.#bodyCreatorMax) throw new Error('gateway: requestBodyTotalBytes must be at least requestBodyCreatorBytes');
    this.#bodyWaitMs = ms(o.requestBodyWaitMs, 30_000, 'requestBodyWaitMs');
    this.#bodyTimeoutMs = ms(o.requestBodyTimeoutMs, 120_000, 'requestBodyTimeoutMs');
    // G4-2: large bodies are checked in worker threads.
    this.#offThread = ms(o.offThreadBodyBytes, MiB, 'offThreadBodyBytes');
    this.#pool = new BodyCheckPool({ size: ms(o.bodyCheckWorkers, 2, 'bodyCheckWorkers') });
    if (o.instance !== undefined && (typeof o.instance !== 'string' || o.instance === '' || o.instance.length > 200)) throw new Error('gateway: instance must be a string of 1 to 200 characters');
    this.#instance = o.instance;
    this.#seenEveryMs = ms(o.usageRecordEveryMs, 5_000, 'usageRecordEveryMs');
    this.#seenEveryTokens = ms(o.usageRecordEveryTokens, 1_000, 'usageRecordEveryTokens');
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
    // Bodies waiting for room are refused now (503), not after their wait.
    for (const w of this.#bodyWaiters.splice(0)) w.cancel();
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
    await this.#pool.close();
    this.#agent.destroy();
  }

  providerHealth(windowMs = 60_000): ProviderHealth {
    const since = Date.now() - windowMs;
    let requests = 0, failed = 0, slow = 0;
    for (const e of this.#providerSeen) if (e.at >= since) { requests++; if (e.failed) failed++; if (e.slow) slow++; }
    return { windowMs, requests, failed, slow };
  }

  #seeProvider(failed: boolean, slow: boolean): void {
    const now = Date.now();
    this.#providerSeen.push({ at: now, failed, slow });
    if (this.#providerSeen.length > 10_000 || this.#providerSeen[0].at < now - 10 * 60_000) this.#providerSeen = this.#providerSeen.filter((e) => e.at >= now - 10 * 60_000).slice(-10_000);
  }

  stats() {
    return {
      clientBufferedBytes: this.#buffered, peakClientBufferedBytes: this.#peakBuffered, droppedClients: this.#dropped,
      stalledClients: this.#stalled, pendingSettlements: this.#pending.size, faults: this.#faults,
      requestBodyBytes: this.#bodyHeld, peakRequestBodyBytes: this.#peakBodyHeld, bodiesRefused: this.#bodiesRefused,
      bodiesWaiting: this.#bodyWaiters.length, bodiesCheckedOffThread: this.#offThreadChecked,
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

  /**
   * A refusal before the body is read (G4-1): the body is not read at all (no resume, so nothing more of it is taken
   * from the socket than its own buffer), and the connection is closed after the reply, so the client cannot go on
   * sending it.
   */
  #refuseUnread(res: http.ServerResponse, r: CreditRefusal) {
    this.#reply(res, { ...r, headers: { ...r.headers, connection: 'close' } });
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
      return this.#refuseUnread(res, gatewayError(400, 'invalid_request_error', 'malformed request target', false));
    }

    // The SDK's reachability check carries no credential (the probe, 1a). Answered quietly; nothing forwarded.
    if (pathname === HELLO && (req.method === 'HEAD' || req.method === 'GET')) {
      req.resume();
      res.writeHead(200, { 'content-length': '0' });
      res.end();
      return;
    }

    if (this.#closing) {
      return this.#refuseUnread(res, { ...gatewayError(503, 'api_error', 'the gateway is shutting down; try again', true), headers: { 'content-type': 'application/json', 'x-should-retry': 'true' } });
    }

    const run = this.#authenticate(req.rawHeaders);
    if (!run) {
      this.#log({ level: 'warn', event: 'request.refused', path: pathname, status: 401, reason: 'no valid run credential' });
      return this.#refuseUnread(res, gatewayError(401, 'authentication_error', 'no valid run credential', false));
    }
    if (pathname !== MESSAGES && pathname !== COUNT_TOKENS) {
      return this.#refuseUnread(res, gatewayError(404, 'not_found_error', 'only POST /v1/messages and /v1/messages/count_tokens are served', false));
    }
    if (req.method !== 'POST') {
      return this.#refuseUnread(res, gatewayError(405, 'invalid_request_error', 'only POST is served', false));
    }

    // G4-1: the body is read only once there is room for it under the per-creator and total bounds; the creator is
    // known from the credential in the headers, so a body of a request with no valid credential is never buffered.
    const read = await this.#readBody(req, run.creatorId);
    if (typeof read === 'string') {
      if (read === 'aborted') return;
      this.#bodiesRefused++;
      const why = read === 'too-large' ? `the body is larger than maxRequestBytes (${this.#maxRequest})`
        : read === 'busy' ? (this.#closing ? 'the gateway is shutting down' : `no room within ${this.#bodyWaitMs} ms under the bounds on bodies being received (this creator ${this.#bodyCreatorMax}, all ${this.#bodyTotalMax} bytes)`)
          : `the body did not arrive within ${this.#bodyTimeoutMs} ms`;
      this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, path: pathname, status: read === 'too-large' ? 413 : read === 'busy' ? 429 : 408, reason: why });
      // Connection: close, so nothing more of the body is read; x-should-retry: false (the probe: it stops the SDK's
      // retries of a status it would otherwise retry).
      const r = read === 'too-large' ? gatewayError(413, 'request_too_large', `the request body is too large (more than ${this.#maxRequest} bytes); nothing was forwarded`, false)
        : read === 'busy' && this.#closing ? gatewayError(503, 'api_error', 'the gateway is shutting down; try again', true)
          : read === 'busy' ? gatewayError(429, 'rate_limit_error', 'too many request bodies are being received at once for this creator or in all; nothing was forwarded', false)
            : gatewayError(408, 'request_timeout', 'the request body did not arrive in time; nothing was forwarded', false);
      return this.#reply(res, { ...r, headers: { ...r.headers, connection: 'close' } });
    }
    let handedOff = false;
    try {
      let body = read.body;
      if (pathname === COUNT_TOKENS) {
        this.#log({ level: 'info', event: 'count_tokens.forwarded', creatorId: run.creatorId, projectId: run.projectId });
        handedOff = true;
        return this.#forward(req, res, client, pathname + search, body, null, run.creatorId, read.release);
      }

      // G3-1, the third report's RISKs, risk (a): ./body-check.mjs checkBody, the same function on both threads. G4-2: a
      // large body is checked in a worker thread, so its decoding, scan and parse never hold the event loop.
      const limits = { maxDepth: this.#maxDepth, maxValues: this.#maxValues };
      let v: BodyVerdict;
      if (body.length >= this.#offThread) {
        try {
          const r = await this.#pool.check(body, limits);
          v = r.verdict;
          body = r.body;
          this.#offThreadChecked++;
        } catch (e) {
          this.#log({ level: 'error', event: 'request.unchecked', creatorId: run.creatorId, projectId: run.projectId, status: 503, reason: errText(e) });
          return this.#reply(res, gatewayError(503, 'api_error', 'the request body could not be checked; nothing was forwarded', false));
        }
      } else v = checkBody(body, limits);
      if (v.verdict === 'utf8') {
        return this.#reply(res, gatewayError(400, 'invalid_request_error', 'the request body is not valid UTF-8; nothing was forwarded', false));
      }
      if (v.verdict === 'scan') {
        this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, status: 400, reason: `body ${v.detail}` });
        return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body is ${v.detail}; nothing was forwarded`, false));
      }
      if (v.verdict === 'shape') {
        return this.#reply(res, gatewayError(400, 'invalid_request_error', 'the request body must be a JSON object with a model', false));
      }
      // The third report's RISK: every top-level key of a Messages request is printable ASCII; one that is not ("ſpeed",
      // which full Unicode case folding reads as "speed") is refused rather than judged by what a parser might fold it to.
      if (v.verdict === 'odd_key') {
        return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body has a top-level key that is not printable ASCII (${JSON.stringify(v.key)}); nothing was forwarded`, false));
      }
      // Risk (a): with no key given twice, the provider reads the same object the check reads (./json.ts), so the raw
      // bytes are forwarded unchanged (REQ-TECH-72).
      if (v.verdict === 'duplicate') {
        this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(v.model, 100)!, status: 400, reason: `duplicate key ${v.path}` });
        return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request body gives the key ${JSON.stringify(v.path.slice(0, 100))} more than once; nothing was forwarded`, false));
      }
      const model = v.model;
      if (!isPricedModel(model, this.#prices)) {
        this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: 'model not in the price table' });
        return this.#reply(res, gatewayError(400, 'invalid_request_error', `model ${JSON.stringify(model.slice(0, 100))} has no price, so a call to it cannot be charged; nothing was forwarded`, false));
      }
      // W1: a request that asks for something the gateway cannot price is never forwarded. A 400 with x-should-retry:
      // false, as for an unpriced model: such a request comes only from a misconfiguration of ours, never from a creator,
      // so it must surface as a fault (the SDK re-sends a 400 up to five times with fewer betas, each refused here at no
      // cost), not as a 402, which the host reads as "out of credits" and turns into a pause asking the creator to pay.
      // unpriceableRequest reads only the fields kept by projectForCheck (./body-check.mjs), on every path.
      const unpriceable = unpriceableRequest(v.check);
      if (unpriceable) {
        this.#log({ level: 'warn', event: 'request.refused', creatorId: run.creatorId, projectId: run.projectId, model: clip(model, 100)!, status: 400, reason: unpriceable });
        return this.#reply(res, gatewayError(400, 'invalid_request_error', `the request asks for something the gateway cannot price: ${unpriceable}; nothing was forwarded or charged`, false));
      }
      handedOff = true;
      return this.#admit(req, res, client, pathname + search, body, run, model, read.release, v.stream === true);
    } finally {
      if (!handedOff) read.release();
    }
  }

  /** The balance check, the call's record, then the forward (REQ-PROD-62, REQ-TECH-70). Releases the body's bytes. */
  async #admit(req: http.IncomingMessage, res: http.ServerResponse, client: { gone: boolean }, pathAndQuery: string, body: Buffer, run: Run, model: string, release: () => void, streamed = false): Promise<void> {
    let handedOff = false;
    try {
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
      const open: Parameters<Charger['openCall']>[0] = { callId, creatorId: run.creatorId, projectId: run.projectId, runId: run.runId, model };
      if (run.kind !== undefined) open.kind = run.kind;
      if (this.#instance !== undefined) open.instance = this.#instance;
      try { await this.#charger.openCall(open); } catch (e) {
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
      handedOff = true;
      return this.#forward(req, res, client, pathAndQuery, body, call, run.creatorId, release, streamed);
    } finally {
      if (!handedOff) release();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Request bodies being received (G4-1)
  // -------------------------------------------------------------------------------------------

  /**
   * Reads a request body within the bounds (G4-1 of docs/verification/credits-gateway-4-2026-12-04.md):
   *   - per request: a body declaring more than maxRequestBytes is refused before any of it is read ('too-large'); one
   *     sent without a declared length, as soon as it passes it;
   *   - per creator and in all: the bytes are taken from requestBodyCreatorBytes and requestBodyTotalBytes BEFORE they
   *     are read: a body of a declared length takes all of it up front, then is read; a body without one takes each
   *     chunk as it comes. Without room, nothing more is read (the request stays paused, so TCP holds the client back)
   *     until room is made, for at most requestBodyWaitMs ('busy');
   *   - in time: the whole body within requestBodyTimeoutMs of the start of reading ('timeout').
   * The bytes stay taken until `release()`: the gateway calls it once the body has been handed to the provider's
   * connection, or refused. Every refusal releases at once.
   */
  async #readBody(req: http.IncomingMessage, creatorId: string): Promise<ReadBody | 'too-large' | 'busy' | 'timeout' | 'aborted'> {
    const cl = req.headers['content-length'];
    const declared = cl !== undefined && /^[0-9]+$/.test(cl) ? Number(cl) : null;
    if (declared !== null && declared > this.#maxRequest) return 'too-large';
    let taken = 0;
    const release = () => { if (taken) { const n = taken; taken = 0; this.#bodyGive(creatorId, n); } };
    if (declared !== null && declared > 0) {
      const got = await this.#bodyRoom(creatorId, declared, req);
      if (got !== true) return got === 'gone' ? 'aborted' : 'busy';
      taken = declared;
    }
    return new Promise((resolve) => {
      // A declared length is read straight into one buffer of that size (no copy at the end); its pages are touched
      // only as bytes arrive. Otherwise the chunks are kept and joined at the end.
      const whole = declared !== null ? Buffer.allocUnsafeSlow(declared) : null;
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (v: ReadBody | 'too-large' | 'busy' | 'timeout' | 'aborted') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req.off('data', onData);
        if (typeof v === 'string') { release(); chunks.length = 0; }
        resolve(v);
      };
      const timer = setTimeout(this.#guard(() => finish('timeout')), this.#bodyTimeoutMs);
      const onData = this.#guard((c: Buffer) => {
        if (done) return;
        if (size + c.length > this.#maxRequest) return finish('too-large');
        if (whole) {
          if (size + c.length > whole.length) return finish('too-large'); // cannot happen: the parser holds to the length
          c.copy(whole, size);
          size += c.length;
          return;
        }
        // No declared length: room for this chunk first, else wait for it with nothing more read.
        if (this.#bodyFits(creatorId, c.length)) {
          this.#bodyTake(creatorId, c.length);
          taken += c.length;
          chunks.push(c);
          size += c.length;
          return;
        }
        req.pause();
        void this.#bodyRoom(creatorId, c.length, req).then(this.#guard((got: boolean | 'gone') => {
          if (done) { if (got === true) this.#bodyGive(creatorId, c.length); return; }
          if (got !== true) return finish(got === 'gone' ? 'aborted' : 'busy');
          taken += c.length;
          chunks.push(c);
          size += c.length;
          req.resume();
        }));
      }, () => finish('aborted'));
      req.on('data', onData);
      req.on('end', () => {
        if (done) return;
        const body = whole ? (size === whole.length ? whole : whole.subarray(0, size)) : Buffer.concat(chunks, size);
        chunks.length = 0;
        finish({ body, release });
      });
      req.on('error', () => finish('aborted'));
      req.on('close', () => { if (!req.complete) finish('aborted'); });
    });
  }

  #bodyFits(creatorId: string, n: number): boolean {
    return this.#bodyHeld + n <= this.#bodyTotalMax && (this.#bodyHeldBy.get(creatorId) ?? 0) + n <= this.#bodyCreatorMax;
  }

  #bodyTake(creatorId: string, n: number) {
    this.#bodyHeld += n;
    this.#bodyHeldBy.set(creatorId, (this.#bodyHeldBy.get(creatorId) ?? 0) + n);
    if (this.#bodyHeld > this.#peakBodyHeld) this.#peakBodyHeld = this.#bodyHeld;
  }

  /** Gives bytes back, then lets in every waiting body that now fits, oldest first. */
  #bodyGive(creatorId: string, n: number) {
    this.#bodyHeld -= n;
    const left = (this.#bodyHeldBy.get(creatorId) ?? 0) - n;
    if (left > 0) this.#bodyHeldBy.set(creatorId, left); else this.#bodyHeldBy.delete(creatorId);
    for (const w of [...this.#bodyWaiters]) {
      if (!this.#bodyFits(w.creatorId, w.bytes)) continue;
      this.#bodyWaiters.splice(this.#bodyWaiters.indexOf(w), 1);
      this.#bodyTake(w.creatorId, w.bytes);
      w.grant();
    }
  }

  /**
   * Takes `n` bytes for `creatorId` now if they fit, else waits for room for at most requestBodyWaitMs. Resolves true
   * (taken), false (no room in time, or the gateway is closing) or 'gone' (the client left meanwhile).
   */
  #bodyRoom(creatorId: string, n: number, req: http.IncomingMessage): Promise<boolean | 'gone'> {
    if (this.#closing) return Promise.resolve(false);
    if (n > this.#bodyCreatorMax) return Promise.resolve(false);
    if (this.#bodyFits(creatorId, n)) { this.#bodyTake(creatorId, n); return Promise.resolve(true); }
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const end = (v: boolean | 'gone') => {
        clearTimeout(timer);
        req.off('close', onClose);
        const i = this.#bodyWaiters.indexOf(w);
        if (i >= 0) this.#bodyWaiters.splice(i, 1);
        resolve(v);
      };
      const onClose = () => end('gone');
      const w: BodyWaiter = { creatorId, bytes: n, grant: () => end(true), cancel: () => end(false) };
      timer = setTimeout(() => end(false), this.#bodyWaitMs);
      req.once('close', onClose);
      this.#bodyWaiters.push(w);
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
  #forward(req: http.IncomingMessage, res: http.ServerResponse, client: { gone: boolean }, pathAndQuery: string, body: Buffer, call: Call | null, creatorId: string, bodySent: () => void = () => {}, streamed = false): Promise<void> {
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
      // G4-1: the body's bytes count against the bounds on bodies until they are handed to the provider's connection.
      let sentOnce = false;
      const sent = () => { if (!sentOnce) { sentOnce = true; try { bodySent(); } catch { /* releasing never fails the call */ } } };
      const done = () => { clearTimeout(stallTimer); clearTimeout(maxTimer); this.#forwards.delete(stop); sent(); };

      // The reply could not be read to its end: stop reading, tell the client if it is still there, abandon the call.
      const cut = (reason: string) => {
        if (ended) return;
        ended = true;
        if (!upRes) see(true);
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

      // Chaos finding 3: a streamed reply is given providerFirstByteMs for its headers and providerStreamStallMs of
      // silence after them; a non-streamed one providerStallMs throughout (it sends nothing until it is complete).
      const forwardedAt = Date.now();
      let seen = false;
      const see = (failed: boolean) => { if (!seen && call) { seen = true; this.#seeProvider(failed, !failed && Date.now() - forwardedAt > this.#slowMs); } };
      const armStall = () => {
        clearTimeout(stallTimer);
        const limit = !streamed ? this.#stallMs : upRes ? this.#streamStallMs : this.#firstByteMs;
        stallTimer = setTimeout(g(() => cut(`the provider sent nothing for ${limit} ms${streamed ? (upRes ? ' (a streamed reply)' : ' (no headers of a streamed reply)') : ''}`)), limit);
      };
      const maxTimer = setTimeout(g(() => cut(`the reply did not end within ${this.#maxMs} ms`)), this.#maxMs);
      this.#forwards.add(stop);

      const upReq = mod.request({
        protocol: up.protocol, hostname: up.hostname.replace(/^\[|\]$/g, ''), port: up.port || undefined,
        method: 'POST', path: basePath + pathAndQuery, headers, agent: this.#agent,
      });
      armStall();
      upReq.once('finish', sent);

      upReq.on('response', g((r: http.IncomingMessage) => {
        upRes = r;
        r.on('error', () => {});
        armStall();
        status = r.statusCode ?? 0;
        see(status === 429 || status >= 500);
        requestId = rawGet(r.rawHeaders, 'request-id')[0] ?? null;
        if (call) {
          const ctype = rawGet(r.rawHeaders, 'content-type')[0] ?? '';
          const c = call;
          const rid = requestId;
          meter = new ReplyMeter({
            sse: /^text\/event-stream\b/i.test(ctype.trim()), contentEncoding: rawGet(r.rawHeaders, 'content-encoding').join(','), maxCopyBytes: this.#maxReplyCopy,
            onSeen: status >= 200 && status < 300 && this.#charger.recordUsage ? (u, m) => this.#seen(c, rid, u, m) : undefined,
          });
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
    // What the client has taken, as far as the gateway can tell: bytes handed to the kernel. socket.bytesWritten counts
    // bytes still queued in Node too, so it grows with every write while the provider streams, which made the deadline
    // never fire while it did (the fourth report's RISK); less what is still queued, it grows only when the socket
    // drains. Bytes in the kernel's buffer count as taken (a few MB on loopback).
    const sent = () => { const sk = res.socket; return sk ? sk.bytesWritten - sk.writableLength : 0; };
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
    this.#seenDone(call);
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

  // -------------------------------------------------------------------------------------------
  // The usage seen so far, recorded on the open call (REQ-PROD-58: a call whose proxy dies is settled from it)
  // -------------------------------------------------------------------------------------------

  /**
   * A streamed reply reported usage (message_start, or a message_delta). Read as the settlement would read it; the input
   * side is written at once, a grown output count when usageRecordEveryMs has passed since the last write or it grew by
   * usageRecordEveryTokens (else a timer writes it when the pause is over). One write in flight per call; the stream
   * never waits for it; a failed write is logged once a call and the next figure tried as usual.
   */
  #seen(call: Call, requestId: string | null, raw: Record<string, unknown>, model: unknown) {
    const st = (call.seen ??= { written: null, attempted: null, writtenAt: 0, latest: null, requestId, writing: false, timer: null, done: false, failedOnce: false });
    if (st.done) return;
    const r = readUsage(raw, model);
    const u: SeenUsage | null = r.ok ? { ...r.usage } : r.floor ? { ...r.floor.usage, unpricedReason: r.reason.slice(0, 500) } : null;
    if (!u) return;
    if (st.latest && u.outputTokens < st.latest.outputTokens) return; // counts are cumulative: never go back
    st.latest = u;
    this.#seenPace(call, st);
  }

  #seenPace(call: Call, st: SeenState) {
    if (st.done || st.writing || !st.latest) return;
    const w = st.written;
    const grown = !w || st.latest.outputTokens > w.outputTokens || st.latest.inputTokens !== w.inputTokens
      || st.latest.cacheReadInputTokens !== w.cacheReadInputTokens || st.latest.cacheWrite5mInputTokens !== w.cacheWrite5mInputTokens
      || st.latest.cacheWrite1hInputTokens !== w.cacheWrite1hInputTokens || (st.latest.webSearchRequests ?? 0) !== (w.webSearchRequests ?? 0);
    if (!grown) return;
    // The first figure (the input side) at once; after any attempt, by time, or by tokens past the last ATTEMPTED figure
    // (so a database that refuses every write is not tried in a loop).
    const a = st.attempted;
    const wait = !a ? 0
      : st.latest.outputTokens - a.outputTokens >= this.#seenEveryTokens ? 0
      : Math.max(0, st.writtenAt + this.#seenEveryMs - Date.now());
    if (wait > 0) {
      if (!st.timer) { st.timer = setTimeout(this.#guard(() => { st.timer = null; this.#seenPace(call, st); }), wait); st.timer.unref?.(); }
      return;
    }
    const u = st.latest;
    st.writing = true;
    st.writtenAt = Date.now();
    st.attempted = u;
    const recordUsage = this.#charger.recordUsage!.bind(this.#charger);
    void Promise.resolve()
      .then(() => recordUsage({ callId: call.callId, providerRequestId: st.requestId, usage: u }))
      .then(() => { st.written = u; }, (e) => {
        if (!st.failedOnce) {
          st.failedOnce = true;
          this.#log({ level: 'warn', event: 'call.usage_record_failed', callId: call.callId, creatorId: call.run.creatorId, projectId: call.run.projectId, reason: errText(e) });
        }
      })
      .finally(() => { st.writing = false; this.#seenPace(call, st); });
  }

  /** The call is being settled: nothing more is recorded as "seen so far". */
  #seenDone(call: Call) {
    const st = call.seen;
    if (!st) return;
    st.done = true;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  }

  /**
   * closeCall, retried after each of closeRetryDelaysMs when it throws (W2). If every try fails, the call is
   * abandoned with what was measured in `measured`, so the cost is never only in a log line.
   */
  async #close(call: Call, c: CloseCall, status: number): Promise<void> {
    this.#seenDone(call);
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
    this.#seenDone(call);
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

  /** The keyed checksum of a spill line (all of it but `mac`, as JSON), or null without a spillKey. */
  #mac(l: Omit<SpillLine, 'mac'>): string | null {
    if (!this.#spillKey) return null;
    return createHmac('sha256', this.#spillKey).update(JSON.stringify({ v: l.v, at: l.at, creatorId: l.creatorId, projectId: l.projectId, close: l.close })).digest('hex');
  }

  /** Whether a line read back carries the checksum the key gives it (always true without a key). */
  #macHolds(l: SpillLine): boolean {
    if (!this.#spillKey) return true;
    const want = this.#mac(l)!;
    return typeof l.mac === 'string' && l.mac.length === want.length && timingSafeEqual(Buffer.from(l.mac), Buffer.from(want));
  }

  async #appendSpill(lines: SpillLine[]): Promise<void> {
    await this.#appendText(this.#spillFile!, lines.map((l) => {
      const { mac: _old, ...rest } = l;
      const mac = this.#mac(rest);
      return JSON.stringify(mac === null ? rest : { ...rest, mac }) + '\n';
    }).join(''));
  }

  /** Appends and fsyncs. Owner-only: created 600, and an existing file set to 600 (only the gateway may write it). */
  async #appendText(file: string, text: string): Promise<void> {
    const fh = await fs.promises.open(file, 'a', 0o600);
    try {
      try { await fh.chmod(0o600); } catch (e) {
        this.#log({ level: 'warn', event: 'spill.permissions', reason: `the spill file's mode could not be set to 600: ${errText(e)}` });
      }
      await fh.write(text);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /** A spill line whose checksum does not hold: not settled, kept aside in `<spill>.rejected`, raised to the team. */
  async #rejectSpillLine(raw: string, line: SpillLine | null, why: string): Promise<void> {
    const c = line?.close;
    const detail = {
      reason: why,
      callId: typeof c?.callId === 'string' ? c.callId.slice(0, 100) : null,
      creatorId: typeof line?.creatorId === 'string' ? line.creatorId.slice(0, 100) : null,
      claimedCostUsdMicros: typeof c?.costUsdMicros === 'number' ? c.costUsdMicros : null,
    };
    this.#log({ level: 'error', event: 'spill.rejected', callId: detail.callId ?? undefined, creatorId: detail.creatorId ?? undefined, reason: `${why}; the line was not settled and is kept in ${this.#spillFile}.rejected` });
    try { await this.#appendText(`${this.#spillFile}.rejected`, raw + '\n'); } catch (e) {
      this.#log({ level: 'error', event: 'spill.rejected', reason: `the rejected line could not be kept aside: ${errText(e)}` });
    }
    if (this.#charger.raise) {
      const alert: GatewayAlert = { kind: 'gateway_spill_rejected', detail };
      try { await this.#charger.raise(alert); } catch (e) {
        this.#log({ level: 'error', event: 'spill.rejected', reason: `the rejected line could not be raised: ${errText(e)}` });
      }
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
      // The fourth report's RISK: with a spillKey, only a line whose keyed checksum holds is settled.
      if (!this.#macHolds(line)) {
        dropped++;
        await this.#rejectSpillLine(raw, line && typeof line === 'object' ? line : null, typeof line?.mac === 'string' ? 'its checksum does not hold (edited, forged, or written under another key)' : 'it carries no checksum');
        continue;
      }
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
