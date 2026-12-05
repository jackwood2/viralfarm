// A small client for Stripe's REST API, on fetch, with no Stripe library (no new npm dependency). Requests are
// form-encoded with Stripe's bracket notation (line_items[0][price]=...), as Stripe's own curl examples send them.
//
// Test mode only: the constructor refuses any key that is not a TEST secret key (sk_test_...), and every object read
// back with livemode true is refused (DECISIONS-PENDING 92). The key is sent only as the Authorization header and is
// never put in an error message.
import { assertTestKey } from './config';
import { PaymentsError } from './errors';

/** The API version every request asks for, so the shapes read here do not move with the account's default. */
export const STRIPE_API_VERSION = '2026-11-18.endive';

export type Params = Record<string, unknown>;

export interface StripeClientOptions {
  secretKey: string;
  /** For tests only: a stand-in for Stripe's API. Not read from the environment, so a deployment cannot be pointed elsewhere by a setting. */
  apiBase?: string;
  fetch?: typeof fetch;
  /** Each request's own timeout (default 10 s). */
  timeoutMs?: number;
}

/** Stripe's bracket form encoding: nested objects as a[b]=, arrays as a[0]= (or a[]= for expand in a query). */
export function formEncode(params: Params): string {
  const out: string[] = [];
  const walk = (v: unknown, key: string) => {
    if (v === undefined) return;
    if (v === null) {
      out.push(`${encodeURIComponent(key)}=`);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, key === 'expand' ? `${key}[]` : `${key}[${i}]`));
    } else if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, `${key}[${k}]`);
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  };
  for (const [k, v] of Object.entries(params)) walk(v, k);
  return out.join('&');
}

export class StripeApiError extends PaymentsError {
  constructor(message: string, status: number, readonly stripeType?: string, readonly stripeCode?: string) {
    super(message, 'stripe', status);
    this.name = 'StripeApiError';
  }
}

/** Anything Stripe returns: an object with an id and the fields we read. */
export type StripeObject = Record<string, any> & { id: string; object: string };

export class StripeClient {
  private readonly key: string;
  private readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  /** When set (within()), every request ends by then: its timeout is cut to what is left, and none starts after it. */
  private deadlineAt: number | null = null;

  constructor(o: StripeClientOptions) {
    this.key = assertTestKey(o.secretKey);
    this.base = (o.apiBase ?? 'https://api.stripe.com').replace(/\/+$/, '');
    this.fetcher = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  /**
   * The same client, for one piece of work: all its requests end within `ms` from now (claim.ts: the work's Stripe
   * requests must end before the creator's claim does). The key is not copied out; the copy shares this client's.
   */
  within(ms: number): StripeClient {
    const c = Object.create(this) as StripeClient;
    c.deadlineAt = Date.now() + ms;
    return c;
  }

  async request(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params = {}, o: { idempotencyKey?: string } = {}): Promise<StripeObject> {
    if (!path.startsWith('/v1/')) throw new PaymentsError(`not a Stripe v1 path: ${path}`, 'invalid');
    const body = formEncode(params);
    const url = method === 'POST' || body === '' ? `${this.base}${path}` : `${this.base}${path}?${body}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.key}`,
      'stripe-version': STRIPE_API_VERSION,
    };
    if (method === 'POST') headers['content-type'] = 'application/x-www-form-urlencoded';
    if (o.idempotencyKey && method === 'POST') headers['idempotency-key'] = o.idempotencyKey;
    const left = this.deadlineAt === null ? this.timeoutMs : Math.min(this.timeoutMs, this.deadlineAt - Date.now());
    if (left <= 0) throw new StripeApiError(`Stripe ${method} ${path}: not sent, the work's time with Stripe ran out`, 0);
    let res: Response;
    try {
      res = await this.fetcher(url, { method, headers, body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(left) });
    } catch (e) {
      throw new StripeApiError(`Stripe ${method} ${path}: no response (${(e as Error).name})`, 0);
    }
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new StripeApiError(`Stripe ${method} ${path}: HTTP ${res.status}, not JSON`, res.status);
    }
    if (!res.ok) {
      const err = json?.error ?? {};
      // Stripe's message, type and code only: never the request, which carries nothing secret but is not needed.
      throw new StripeApiError(`Stripe ${method} ${path}: HTTP ${res.status} ${String(err.type ?? '')} ${String(err.code ?? '')} ${String(err.message ?? '').slice(0, 300)}`.trim(), res.status, err.type, err.code);
    }
    if (json && typeof json === 'object' && json.livemode === true) {
      throw new PaymentsError(`Stripe ${method} ${path} returned a live-mode object: refused (test mode only)`, 'not_test_mode');
    }
    return json as StripeObject;
  }

  /** GET that returns null on 404 (an object that does not exist in this account and mode). */
  async retrieve(path: string, params: Params = {}): Promise<StripeObject | null> {
    try {
      return await this.request('GET', path, params);
    } catch (e) {
      if (e instanceof StripeApiError && e.status === 404) return null;
      throw e;
    }
  }
}
