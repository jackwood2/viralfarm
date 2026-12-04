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

/** What the gateway needs from the credit balance. All amounts are millionths of a US dollar. */
export interface Charger {
  /** False when the balance is zero or below. */
  canSpend(creatorId: string): Promise<boolean>;
  /** Recorded BEFORE the request is forwarded. `runId` is the run credential's run. */
  openCall(call: { callId: string; creatorId: string; projectId: string; runId: string; model: string }): Promise<void>;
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
  /** Largest request body accepted. Default 64 MiB (a guard, not a provider limit). */
  maxRequestBytes?: number;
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
}
