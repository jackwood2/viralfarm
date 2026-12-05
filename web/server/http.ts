// What every API route shares: the answer for a missing session, the check that a request that changes something came
// from our own pages, the mapping of the back end's errors to plain messages, the last check that no answer holds a
// secret (REQ-PROD-77, REQ-TECH-91), request bodies read only up to what the route needs, and the limit on how often one
// creator may poll.
import { ProjectsError } from '@backend/projects';
import { CreditsError } from '@backend/credits';
import { PaymentsError, PlanNeedsPaymentError, CheckoutLimitError } from '@backend/payments';
import { config, secretValues } from './config';
import { requireCreator, signedInUser, creatorFor, Unauthenticated, type Creator } from './session';
import { pool } from './db';
import { pollAllowed } from './limits';
import { plainForCreator } from './plain';
export { plainForCreator } from './plain';
import { API_CSP, NO_STORE, STATIC_SECURITY_HEADERS } from './headers';
export { BODY } from './bodies';

export class HttpError extends Error {
  /** `extra`: plain fields added to the JSON answer beside `error` (never anything secret). */
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/**
 * What every API answer carries: no caching, and the security headers (server/headers.ts). A request with a body does
 * not pass through the proxy (proxy.ts), so the routes set them themselves.
 */
export const ANSWER_HEADERS: Record<string, string> = {
  'cache-control': NO_STORE,
  'content-security-policy': API_CSP,
  ...Object.fromEntries(STATIC_SECURITY_HEADERS),
};

/** A redirect from a route (303), with the same headers as every answer. */
export function redirectTo(url: URL | string): Response {
  return new Response(null, { status: 303, headers: { location: String(url), ...ANSWER_HEADERS } });
}

/** A JSON answer. Withheld (500) if it holds any secret value the server knows. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  let text = JSON.stringify(body);
  for (const s of secretValues()) {
    if (text.includes(s)) {
      console.error(JSON.stringify({ event: 'web.reply_withheld', why: 'a reply held a secret value' }));
      status = 500;
      text = JSON.stringify({ error: 'Something went wrong on our side.' });
      break;
    }
  }
  return new Response(text, { status, headers: { 'content-type': 'application/json; charset=utf-8', ...ANSWER_HEADERS, ...headers } });
}

/**
 * REQ-TECH-91: a request that changes anything must come from one of our own pages. The browser's Origin must be this
 * app's (APP_ORIGIN), and Sec-Fetch-Site, when sent, must say same-origin. A request with no Origin is refused.
 */
export function assertSameOrigin(req: Request): void {
  const origin = req.headers.get('origin');
  if (!origin || origin !== config().appOrigin) throw new HttpError(403, 'This request did not come from the app\'s own pages.');
  const site = req.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') throw new HttpError(403, 'This request did not come from the app\'s own pages.');
}

// ---------------------------------------------------------------------------------------------------------------------
// What a creator is told, and what the team is told instead
// ---------------------------------------------------------------------------------------------------------------------

/** Text with every secret value the server holds blanked out (for the team's log and alerts). */
export function scrubbed(text: string): string {
  let out = text;
  for (const s of secretValues()) out = out.split(s).join('[secret]');
  return out;
}

const lastAlert = new Map<string, number>();
/** At most one alert row per kind a minute from this process; every occurrence is in the log. */
const ALERT_EVERY_MS = 60_000;

/**
 * The detail a creator is not shown (an internal path, a tool's command line, a stack, a server fault): written to the
 * team's log every time, and raised as an `alerts` row (kind `web_<what>`), at most once a minute per kind.
 */
export function tellTeam(what: string, detail: Record<string, unknown>): void {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) clean[k] = typeof v === 'string' ? scrubbed(v).slice(0, 2000) : v;
  console.error(JSON.stringify({ event: `web.${what}`, ...clean }));
  const kind = `web_${what}`;
  const now = Date.now();
  if ((lastAlert.get(kind) ?? 0) > now - ALERT_EVERY_MS) return;
  lastAlert.set(kind, now);
  void pool().query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [kind, JSON.stringify(clean)]).catch(() => {});
}

/** A back-end message made readable: setting names in capitals left out, the first letter capital. */
function tidy(m: string): string {
  return m.replace(/\s*\(([A-Z_]{3,})\)/g, '').replace(/^./, (c) => c.toUpperCase());
}

const FALLBACK: Record<string, string> = {
  invalid: 'That request was not valid.',
  not_allowed: 'That cannot be done now.',
  limit: 'That is over a limit of this project.',
  refused_file: 'That file could not be used. Nothing was stored.',
  no_credits: 'Your credit balance is at zero. Add credits first.',
};

/**
 * What a creator is told for a ProjectsError: the back end's own message when it is plain words, otherwise a fixed
 * message for its kind; the withheld message goes to the team (tellTeam). Pictures get the messages they need.
 */
export function creatorMessage(e: ProjectsError, where: string): string {
  const m = tidy(e.message);
  if (e.code === 'refused_file' && /PNG, JPEG, GIF or WebP/.test(m)) return 'A reference must be a PNG, JPEG, GIF or WebP picture.';
  if (e.code === 'refused_file' && /declares .* pixels/.test(m)) return 'That picture has too many pixels to be read. Nothing was stored.';
  if (e.code === 'refused_file' && /could not be decoded|not a well-formed picture|encoded again/.test(e.message)) {
    tellTeam('detail_withheld', { where, code: e.code, detail: e.message.slice(0, 1500) });
    return 'That picture could not be read. Nothing was stored. Please send another PNG, JPEG, GIF or WebP picture.';
  }
  if (e.code === 'limit' && /reference pictures/.test(m)) return 'This project already keeps the most reference pictures it may.';
  if (plainForCreator(m)) return m;
  tellTeam('detail_withheld', { where, code: e.code, detail: e.message.slice(0, 1500) });
  return FALLBACK[e.code] ?? 'That request was not valid.';
}

/** Maps an error to a status and a message a creator may see. Never the error's internals for a server fault. */
export function errorResponse(e: unknown, where = 'web'): Response {
  if (e instanceof Unauthenticated) return json({ error: 'Please sign in.' }, 401);
  if (e instanceof HttpError) return json({ ...e.extra, error: e.message }, e.status, e.headers);
  if (e instanceof ProjectsError) {
    const status = ({ invalid: 400, not_found: 404, not_allowed: 409, limit: 409, refused_file: 400, no_credits: 409 } as Record<string, number>)[e.code];
    if (status === 404) return json({ error: 'Not found.' }, 404);
    if (status) return json({ error: creatorMessage(e, where) }, status);
  }
  if (e instanceof PlanNeedsPaymentError) {
    // An overdue (or unfinished) plan: Stripe's portal, where it is paid; never a second subscription.
    return json({ error: 'Your plan has a payment to finish. Stripe\'s page to pay it is opening.', portalUrl: e.portalUrl, needsPayment: true }, 409);
  }
  if (e instanceof CheckoutLimitError) {
    return json({ error: 'You have opened the payment page many times just now. Please wait a few minutes and try again.' }, 429, { 'retry-after': String(e.retryAfterSeconds) });
  }
  if (e instanceof PaymentsError) {
    if (e.code === 'already_subscribed') return json({ error: 'You already have the plan.' }, 409);
    if (e.code === 'no_paid_plan') return json({ error: 'Extra credits can be bought on the plan only.' }, 409);
    if (e.code === 'not_found') return json({ error: 'Not found.' }, 404);
    if (e.code === 'invalid') return json({ error: 'That request was not valid.' }, 400);
    if (e.code === 'busy') return json({ error: 'Another payment request of yours is still being made. Please try again in a moment.' }, 409, { 'retry-after': '5' });
  }
  if (e instanceof CreditsError && e.code === 'invalid') return json({ error: 'That request was not valid.' }, 400);
  tellTeam('server_error', { where, name: (e as Error)?.name ?? null, error: String((e as Error)?.message ?? e).slice(0, 1500), stack: String((e as Error)?.stack ?? '').slice(0, 1500) });
  return json({ error: 'Something went wrong on our side. Please try again.' }, 500);
}

// ---------------------------------------------------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------------------------------------------------

/** Runs a route body for a signed-in creator: 401 with no data when there is no session (REQ-PROD-39). */
export async function asCreator(fn: (c: Creator) => Promise<Response>, where = 'api'): Promise<Response> {
  try {
    const c = await requireCreator();
    return await fn(c);
  } catch (e) {
    return errorResponse(e, where);
  }
}

/** The same, for a route that changes something: the origin is checked first. */
export async function asCreatorChanging(req: Request, fn: (c: Creator) => Promise<Response>, where = 'api'): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    return errorResponse(e, where);
  }
  return asCreator(fn, where);
}

/**
 * A route the pages poll (the project, the list, the balance, the credits page): the session is checked, then the
 * creator's polling limit (limits.ts), before anything is asked of the database. Over the limit: 429 with Retry-After,
 * given after a pause, and the page waits longer before it asks again.
 */
export async function asCreatorPolling(fn: (c: Creator) => Promise<Response>, where = 'poll'): Promise<Response> {
  try {
    const u = await signedInUser();
    if (!u) throw new Unauthenticated();
    const wait = pollAllowed(u.userId);
    if (wait > 0) {
      // Answered after a pause (up to 2 s; a timer, no work): a client that asks again at once is slowed down to the
      // limit's pace instead of spinning, and the server's time goes to the other creators.
      await new Promise((r) => setTimeout(r, Math.min(wait, 2) * 1000));
      return json({ error: 'Too many requests just now. The page will ask again shortly.' }, 429, { 'retry-after': String(wait) });
    }
    return await fn({ ...u, creatorId: await creatorFor(u.userId) });
  } catch (e) {
    return errorResponse(e, where);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The request's body, at most `max` bytes, read as it arrives: a declared length over `max` is refused before anything
 * is read, and a body without a length (chunked) is cut off with 413 as soon as it passes `max`. Call it only after the
 * checks that need no body (the origin, the session).
 */
export async function readBody(req: Request, max: number): Promise<Buffer> {
  const declared = req.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > max)) throw new HttpError(413, 'Too large.');
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'Too large.', { connection: 'close' });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

/** A JSON body, at most `max` bytes, an object. */
export async function readJson(req: Request, max: number): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers.get('content-type') ?? '')) throw new HttpError(415, 'Send JSON.');
  const raw = await readBody(req, max);
  try {
    const v = JSON.parse(raw.toString('utf8') || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'Not a JSON object.');
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
