// The gateway's contracts (REQ-TECH-69 to 73). lib/credits is adapted to `Charger` later; the gateway depends on
// nothing else of it.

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
}

/** What the gateway needs from the credit balance. All amounts are millionths of a US dollar. */
export interface Charger {
  /** False when the balance is zero or below. */
  canSpend(creatorId: string): Promise<boolean>;
  /** Recorded BEFORE the request is forwarded. */
  openCall(call: { callId: string; creatorId: string; projectId: string; model: string }): Promise<void>;
  /** Records the call's measured cost and deducts it. */
  closeCall(call: { callId: string; costUsdMicros: number; usage: ReportedUsage; providerRequestId: string | null; confirmed: true }): Promise<void>;
  /** The reply was never read to its end, or could not be priced: the call stays open and unconfirmed, raised to the team. */
  abandonCall(call: { callId: string; reason: string }): Promise<void>;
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
}
