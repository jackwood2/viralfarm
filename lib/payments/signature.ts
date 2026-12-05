// Stripe-Signature, checked as Stripe's documentation says for a manual check (docs.stripe.com/webhooks, "Verify
// webhook signatures manually", retrieved 2026-12-05): split the header on ',' then each entry on '='; keep `t` and
// every `v1`, ignore every other entry (v0, debug metadata, unknown ones); the signed payload is `${t}.${raw body}`;
// HMAC-SHA256 with the endpoint's secret; constant-time compare against every v1; then reject a timestamp outside the
// tolerance (Stripe's libraries default to 5 minutes; a tolerance of 0 is refused, as Stripe warns it disables the check).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { SignatureError } from './errors';

export const DEFAULT_TOLERANCE_SECONDS = 300;

export interface VerifyOptions {
  toleranceSeconds?: number;
  /** The current time in seconds since the epoch; for tests. */
  nowSeconds?: number;
}

function hmacHex(secret: string, t: string, body: Buffer): Buffer {
  return createHmac('sha256', secret).update(`${t}.`).update(body).digest();
}

/**
 * Checks a raw body against its Stripe-Signature header. Returns the signed timestamp; throws SignatureError otherwise.
 * `body` must be the exact bytes received: parsing and re-serializing JSON changes them.
 */
export function verifyStripeSignature(body: Buffer, header: string | string[] | undefined, secret: string, o: VerifyOptions = {}): number {
  const tolerance = o.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance <= 0) throw new Error('toleranceSeconds must be above 0');
  if (header === undefined || header === '' || Array.isArray(header)) throw new SignatureError('no single Stripe-Signature header', 'missing');
  let t: string | undefined;
  const v1: string[] = [];
  for (const entry of header.split(',')) {
    const i = entry.indexOf('=');
    if (i <= 0) continue;
    const k = entry.slice(0, i).trim();
    const v = entry.slice(i + 1).trim();
    if (k === 't') {
      if (t !== undefined) throw new SignatureError('two timestamps in Stripe-Signature', 'malformed');
      t = v;
    } else if (k === 'v1') v1.push(v);
  }
  if (t === undefined || !/^\d{1,12}$/.test(t)) throw new SignatureError('Stripe-Signature has no valid timestamp', 'malformed');
  if (v1.length === 0) throw new SignatureError('Stripe-Signature has no v1 signature', 'malformed');
  const expected = hmacHex(secret, t, body);
  const match = v1.some((s) => {
    if (!/^[0-9a-f]{64}$/.test(s)) return false;
    return timingSafeEqual(Buffer.from(s, 'hex'), expected);
  });
  if (!match) throw new SignatureError('no v1 signature matches', 'no_match');
  const ts = Number(t);
  const now = o.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (now - ts > tolerance) throw new SignatureError('the signature is older than the tolerance', 'too_old');
  if (ts - now > tolerance) throw new SignatureError('the signature is dated in the future beyond the tolerance', 'too_new');
  return ts;
}

/** A Stripe-Signature header for `body`, as Stripe makes one. For tests and for replaying fetched events to our receiver. */
export function signStripePayload(body: Buffer | string, secret: string, tSeconds = Math.floor(Date.now() / 1000)): string {
  const b = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return `t=${tSeconds},v1=${hmacHex(secret, String(tSeconds), b).toString('hex')}`;
}
