// The gateway's contracts (REQ-TECH-69 to 73). lib/credits/charger.ts implements `Charger` on the credit balance; the
// gateway depends on nothing else of lib/credits.

/**
 * The token counts the provider's reply reported for one call, of every kind the price table bills
 * (docs/evidence/agent-sdk.md, section 9; docs/evidence/provider-prices.md, 1.1). Never a figure the client sent.
 */
export interface ReportedUsage {
  /** The model the reply names (the one priced). For an error reply that carries no usage: the requested model. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  /** `usage.cache_creation.ephemeral_5m_input_tokens` */
  cacheWrite5mInputTokens: number;
  /** `usage.cache_creation.ephemeral_1h_input_tokens` */
  cacheWrite1hInputTokens: number;
  /** `usage.server_tool_use.web_search_requests`, when positive: priced per search (evidence 1.4). */
  webSearchRequests?: number;
  /** `usage.inference_geo`, when "us": every token kind at 1.1 times (evidence 1.3). */
  inferenceGeo?: 'us';
  /** `usage.speed`, when "fast": a floor, at evidence 1.3's fast-mode prices where it lists the model. */
  speed?: 'fast';
}

/**
 * The usage a streamed reply has reported SO FAR (the input side from `message_start`, the cumulative output count from
 * the latest `message_delta`), recorded on the open call while the reply streams so that a call whose proxy dies can
 * be settled from it (lib/credits settleOpenModelCalls). `unpricedReason`: the reading was a floor (./usage.ts).
 */
export interface SeenUsage extends ReportedUsage {
  unpricedReason?: string;
}

/** A call's settlement, once its reply has been read and its usage measured. All amounts in millionths of a dollar. */
export type CloseCall =
  /** The usage was priced exactly. */
  | { callId: string; costUsdMicros: number; usage: ReportedUsage; providerRequestId: string | null; confirmed: true }
  /**
   * The usage held something the price table does not price exactly (W1 of the credits-gateway verification): the
   * cost is a FLOOR, what could be priced at the standard table, never more than the provider charged as far as is
   * known. It is deducted all the same, and the call is raised to the team with `unpricedReason`.
   */
  | { callId: string; costUsdMicros: number; usage: ReportedUsage; providerRequestId: string | null; confirmed: false; unpricedReason: string };

/** What was measured of a call that is abandoned anyway (a deduction that failed every retry). */
export interface MeasuredCall {
  costUsdMicros: number;
  usage: ReportedUsage;
  providerRequestId: string | null;
  confirmed: boolean;
  unpricedReason?: string;
}

/**
 * What a run's calls are charged as (item 7 of the third credits-gateway fix): `model`, the agent's calls (the
 * default), or `screening`, the screener's (REQ-PROD-58, 68). Carried by the run credential
 * (`issueRunCredential({ kind })`) into `openCall`, so one Charger and one record serve both.
 */
export type CallKind = 'model' | 'screening';

/** What the gateway needs from the credit balance. All amounts are millionths of a US dollar. */
export interface Charger {
  /** False when the balance is zero or below. */
  canSpend(creatorId: string): Promise<boolean>;
  /**
   * Recorded BEFORE the request is forwarded. `runId` is the run credential's run. `kind` is present only when the run
   * credential was issued with one (absent: `model`).
   */
  openCall(call: { callId: string; creatorId: string; projectId: string; runId: string; model: string; kind?: CallKind; instance?: string }): Promise<void>;
  /**
   * Optional: records on the OPEN call the usage the reply has reported so far, and the provider's request id. Called
   * while the reply streams (never awaited by the stream), at most one at a time per call; a call already settled is
   * left as it is. `instance` on openCall names the proxy holding the call (absent: no instance was given).
   */
  recordUsage?(seen: { callId: string; providerRequestId: string | null; usage: SeenUsage }): Promise<void>;
  /**
   * Records the call's measured cost and deducts it (a floor when `confirmed` is false, then also raised to the
   * team). Retried by the gateway when it throws, so it must be idempotent for the same call and figures.
   */
  closeCall(call: CloseCall): Promise<void>;
  /**
   * No usage could be read (a cut-off stream, the provider unreachable or stalled), or closeCall failed every retry:
   * the call stays unconfirmed and is raised to the team. `measured` carries the measured cost and usage when there
   * were any (the closeCall that failed), so the cost is never only in a log line. Nothing is deducted.
   */
  abandonCall(call: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void>;
  /** Optional: raises something to the team that is not one call's settlement (a rejected spill line). */
  raise?(alert: GatewayAlert): Promise<void>;
}

/** The HTTP reply the gateway sends when the balance is at zero or below (REQ-TECH-71). */
export interface CreditRefusal {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * One log line. Never holds a key, a run credential, a prompt or a reply body: only ids, counts, statuses and the
 * gateway's own reasons. `clientSessionId` / `clientAgentId` are what the client said (x-claude-code-session-id,
 * x-claude-code-agent-id): recorded, never used for attribution (REQ-TECH-73).
 */
export interface GatewayLogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  callId?: string;
  creatorId?: string;
  projectId?: string;
  model?: string;
  path?: string;
  status?: number;
  costUsdMicros?: number;
  providerRequestId?: string | null;
  clientSessionId?: string | null;
  clientAgentId?: string | null;
  reason?: string;
  ms?: number;
}

/** What the gateway saw of the provider over a recent window (providerHealth; chaos finding 5). */
export interface ProviderHealth {
  windowMs: number;
  /** Requests whose fate was known in the window (headers received, or cut before them). */
  requests: number;
  /** Of them: answered 429, 5xx or 529, or not answered at all (unreachable, cut, stalled before the headers). */
  failed: number;
  /** Of them: headers later than providerSlowMs. */
  slow: number;
}

export interface GatewayOptions {
  /** Where requests go: https://api.anthropic.com in production, a stand-in in tests. */
  upstreamBaseUrl: string;
  /** The provider's key. Held privately, added to each forwarded request as x-api-key; never logged or returned. */
  providerApiKey: string;
  charger: Charger;
  /** Model -> prices (lib/agent/prices.ts). Default: loadPriceTable() (the evidence table, with PRICE_* overrides). */
  priceTable?: Record<string, import('../agent/prices').PriceEntry>;
  /** The refusal at zero balance. Default: defaultCreditRefusal(). Replaceable until fixed against the real SDK. */
  creditRefusal?: () => CreditRefusal;
  log?: (entry: GatewayLogEntry) => void;
  /**
   * Largest request body accepted, per request (per connection at a time). Default 64 MiB: a guard, not a provider
   * limit. No request-size limit of the provider, and no bound on the largest body the Agent SDK sends, is in
   * docs/evidence (its images and PDFs travel inline as base64 and are trimmed only past limits the evidence does not
   * quote), so nothing supports a lower figure yet; see the README, "Request bodies". A body declaring more is refused
   * 413 before any of it is read; one sent without a length, as soon as it passes this.
   */
  maxRequestBytes?: number;
  /**
   * G4-1 of docs/verification/credits-gateway-4-2026-12-04.md: the most bytes of request bodies held for ONE creator at
   * once, from the first byte received until the body has been checked and handed to the provider's connection.
   * Default 128 MiB (two bodies of the largest size). A body that would pass it is not read (TCP holds the client
   * back) until room is made, for at most requestBodyWaitMs; then it is refused 429 with x-should-retry: false. Must be
   * at least maxRequestBytes.
   */
  requestBodyCreatorBytes?: number;
  /** G4-1: the same for all creators together. Default 256 MiB. At least requestBodyCreatorBytes. */
  requestBodyTotalBytes?: number;
  /** G4-1: how long a body waits for room under the two bounds above before it is refused 429. Default 30,000 ms. */
  requestBodyWaitMs?: number;
  /**
   * G4-1: the longest a body may take to arrive once it is being read; past it the request is refused 408 (x-should-retry:
   * false) and its bytes released. Default 120,000 ms (64 MiB at about 0.5 MiB/s); Node's own limit is 300 s.
   */
  requestBodyTimeoutMs?: number;
  /**
   * G4-2: a /v1/messages body of at least this many bytes is decoded, scanned and parsed in a worker thread, not on
   * the event loop that passes other creators' streams on. Default 1 MiB (the worst body measured costs the main
   * thread about 15 ms a MiB). Smaller bodies are checked on the main thread by the same function.
   */
  offThreadBodyBytes?: number;
  /** G4-2: how many worker threads check large bodies, each one body at a time (default 2). */
  bodyCheckWorkers?: number;
  /** Largest non-streamed reply copied for measuring. Default 64 MiB; a larger one is passed on but unconfirmed. */
  maxReplyCopyBytes?: number;
  /** The address the agent is given (agentEnvironment). Default: the address listen() bound. */
  publicUrl?: string;
  /**
   * The longest the provider may send nothing (no headers, no byte of the reply) before the call is given up on and
   * abandoned. Default 10 minutes: a streamed reply carries `ping` events through long pauses (evidence section 4),
   * so a silent stream is stalled long before this; the margin is for a non-streamed reply, which sends nothing
   * until it is complete.
   */
  providerStallMs?: number;
  /**
   * Chaos finding 3: for a request asking for a STREAMED reply (`"stream": true`, as the Agent SDK sends), the longest
   * the provider may take to send the reply's headers, and the longest it may then send nothing. A streamed reply's
   * headers come before the model's work (the reply is written as it is made), and the stream carries `ping` events
   * through pauses, so a hung provider is told apart in about a minute, not in providerStallMs (meant for a non-streamed
   * reply, which sends nothing until it is complete). Defaults 60,000 and 120,000 ms: PLACEHOLDERS (no measurement of
   * the provider's time to first byte is in docs/evidence; set from the deployed system's own timings). Past either, the
   * call is cut and abandoned (raised, charged nothing: the provider sent no reply), and the Agent SDK tries again.
   */
  providerFirstByteMs?: number;
  providerStreamStallMs?: number;
  /**
   * Chaos finding 5: a reply whose headers took longer than this is counted as slow in providerHealth(). Default
   * 5,000 ms (a PLACEHOLDER; for a streamed reply the headers come with message_start: the time to first token).
   */
  providerSlowMs?: number;
  /**
   * The longest a reply may take from forwarding to its end, however steadily it arrives. Default 60 minutes: the
   * largest reply is 128,000 output tokens (evidence provider-prices 1.2), which at an assumed 40 tokens a second
   * (our guess, not measured) takes 53 minutes. Past it the call is abandoned.
   */
  providerMaxMs?: number;
  /** Pauses before each retry of a closeCall that threw. Default [100, 500, 2000] ms: four tries in all. */
  closeRetryDelaysMs?: number[];
  /**
   * F1: the most held for one client that reads slower than the provider sends (default 8 MiB); past it the client is
   * dropped and the reply is still read to its end and charged. The provider's stream is never paused.
   */
  clientBufferBytes?: number;
  /** F1: the most held for all slow clients together (default 256 MiB); past it the client being written to is dropped. */
  clientBufferTotalBytes?: number;
  /** How long close() lets calls in flight finish and be charged before cutting them (default 30,000 ms). */
  closeGraceMs?: number;
  /**
   * G3-2: the most held for all the connections of ONE creator together (default the smaller of 64 MiB and
   * clientBufferTotalBytes). Past it, that creator's connection holding the most is dropped. And when all clients
   * together pass clientBufferTotalBytes, the connections dropped are those of the creator holding the most, never
   * those of a creator holding less: one creator's stalled connections cost only that creator its replies.
   */
  clientBufferCreatorBytes?: number;
  /**
   * G3-2: a client that has bytes waiting and has taken none of them for this long is dropped (its connection closed;
   * the reply is still read to its end and charged once). Default 120,000 ms: the Agent SDK reads a stream as it
   * arrives, so two minutes without reading a byte is a client that has stopped.
   */
  clientStallMs?: number;
  /** G3-1: deepest JSON nesting accepted in a /v1/messages body (default 64, ./json.ts); deeper is refused 400. */
  maxJsonDepth?: number;
  /** G3-1: most JSON keys and values accepted in a /v1/messages body (default 1,000,000, ./json.ts); more is refused 400. */
  maxJsonValues?: number;
  /**
   * C3-1: a measured settlement the Charger could not take (closeCall and abandonCall each failed every retry: the
   * database unreachable) is kept in memory and closeCall is tried again with a growing pause (1 s doubling to 60 s)
   * for this long (default 15 minutes), then given up in memory. Meanwhile it is in the spill file (below), if set.
   */
  pendingRetryMs?: number;
  /**
   * C3-1: a local append-only file (JSON lines) where each such settlement is written as soon as it is kept in memory,
   * so a crash or a restart does not lose it. `replaySpill()` (a start-up step) settles every line it holds and keeps
   * only those still failing. No default: without it a settlement still failing after pendingRetryMs, or when the
   * process stops, is lost from memory and only the call's open record remains (raised by lib/credits'
   * raiseOpenModelCalls, settled by hand).
   */
  spillFile?: string;
  /**
   * The fourth report's RISK (spill lines trusted as written): a secret, at least 32 characters, from which each spill
   * line gets a keyed checksum (HMAC-SHA256 over the line). With it, replaySpill() settles only lines whose checksum
   * holds; any other line (forged, edited, or written without the key) is not settled, is moved to
   * `<spillFile>.rejected` and is raised to the team (a `spill.rejected` log line at level error, and the Charger's
   * `raise`, if it has one). Without it lines are trusted as written, as before. Give it whenever spillFile is given;
   * keep it out of the spill file's directory.
   */
  spillKey?: string;
  /**
   * This proxy's instance, as its program's heartbeat names it (lib/ops startHeartbeat): written on each call's record
   * when it is opened, so that a call left open by a proxy that is gone can be told from one a live proxy still holds
   * (lib/credits settleOpenModelCalls). Absent: calls carry no instance and are never settled automatically.
   */
  instance?: string;
  /**
   * The usage a streamed reply has reported so far is recorded on the open call (Charger.recordUsage): the input side
   * as soon as `message_start` passes, then the output count when it has grown and either usageRecordEveryMs has passed
   * since the last write or it grew by usageRecordEveryTokens. Defaults 5,000 ms and 1,000 tokens: PLACEHOLDERS (set
   * from the deployed database's load). One write in flight per call; the stream never waits for it.
   */
  usageRecordEveryMs?: number;
  usageRecordEveryTokens?: number;
}

/** Something the gateway raises to the team beyond a single call (lib/credits writes it as an alerts row). */
export interface GatewayAlert {
  kind: 'gateway_spill_rejected';
  detail: Record<string, string | number | null>;
}
