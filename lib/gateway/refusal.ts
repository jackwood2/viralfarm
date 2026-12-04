// The gateway's own replies, all in the Messages API's error shape ({"type":"error","error":{type,message}}).
//
// The refusal at zero balance (REQ-TECH-71) is NOT yet known to be the right form for the real Agent SDK: the
// documentation does not say what status or body a gateway should send, or what the SDK then reports to its host
// (docs/evidence/agent-sdk.md, "Not found / not stated"). The SDK's error kinds include 'billing_error' (section 4,
// SDKAssistantMessageError); which HTTP status maps to it is not stated. Hence one replaceable function, and a
// marker in the message the host can look for until the form is fixed by a test against the real SDK.
import type { CreditRefusal } from './types';

/** Found in the default refusal's message; the host recognises a credit refusal by it. */
export const CREDIT_REFUSAL_MARKER = 'ViralFarm: credit balance exhausted';

export function defaultCreditRefusal(): CreditRefusal {
  return {
    status: 402,
    headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
    body: JSON.stringify({ type: 'error', error: { type: 'billing_error', message: CREDIT_REFUSAL_MARKER } }),
  };
}

/** Whether some text the host sees (an error message, a body) comes from a credit refusal. */
export const isCreditRefusal = (text: string): boolean => typeof text === 'string' && text.includes(CREDIT_REFUSAL_MARKER);

/** One of the gateway's own error replies. `retry` false adds x-should-retry: false (evidence section 4). */
export function gatewayError(status: number, type: string, message: string, retry: boolean | null): CreditRefusal {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (retry !== null) headers['x-should-retry'] = String(retry);
  return { status, headers, body: JSON.stringify({ type: 'error', error: { type, message: `ViralFarm gateway: ${message}` } }) };
}
