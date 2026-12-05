// How large a request body each route may have: what it really needs (item 4 of docs/handover/fix-web-payments.md).
// Each route reads its body as it arrives and stops at its limit (server/http.ts, readBody), after the checks that need
// no body (the origin, the session).
//
// A request that carries a body never goes through the proxy (web/proxy.ts, its matcher): with a proxy, Next.js copies
// every request body for it and waits for the WHOLE body before going on, even when the proxy answers at once
// (next/dist/server/next-server.js, runMiddleware: `finally { await requestData.body.finalize() }`, which waits for the
// request's end), so no limit in a route could act before an unbounded body had been taken in (the Verifier's 256 MB
// chunked body).
import { UPLOAD_MAX_BYTES } from './constants';

export const BODY = {
  /** The sign-in routes: an email (at most 254), a password (at most 200), a path to go to next (at most 500). */
  auth: 4 * 1024,
  /** A payment page: {kind, pack}. */
  payment: 1024,
  /** A message: at most MESSAGE_MAX_CHARS (8000) characters, up to four bytes each, and twenty picture ids. */
  message: 40 * 1024,
  /** Stripe's notices (lib/payments' receiver allows 1 MiB). */
  webhook: 1024 * 1024,
  /** A route that reads no body (stop, portal, sign-out): an empty form at most. */
  none: 1024,
} as const;

/** REFERENCE_MAX_COUNT as the proxy sees it (lib/projects reads and checks it again); 10 when unset or malformed. */
function maxPictures(env: Record<string, string | undefined>): number {
  const n = Number(env.REFERENCE_MAX_COUNT?.trim());
  return Number.isSafeInteger(n) && n >= 1 && n <= 100 ? n : 10;
}

/** The new-project form: every picture allowed at its largest, and the text. */
export function newProjectFormMax(env: Record<string, string | undefined> = process.env): number {
  return UPLOAD_MAX_BYTES * maxPictures(env) + 100_000;
}
