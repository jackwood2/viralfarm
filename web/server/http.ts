// What every API route shares: the answer for a missing session, the check that a request that changes something came
// from our own pages, the mapping of the back end's errors to plain messages, and the last check that no answer holds a
// secret (REQ-PROD-77, REQ-TECH-91).
import { ProjectsError } from '@backend/projects';
import { CreditsError } from '@backend/credits';
import { PaymentsError } from '@backend/payments';
import { config, secretValues } from './config';
import { requireCreator, Unauthenticated, type Creator } from './session';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const NO_STORE = { 'cache-control': 'private, no-store' };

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
  return new Response(text, { status, headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE, ...headers } });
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

/** Maps an error to a status and a message a creator may see. Never the error's internals for a server fault. */
export function errorResponse(e: unknown): Response {
  if (e instanceof Unauthenticated) return json({ error: 'Please sign in.' }, 401);
  if (e instanceof HttpError) return json({ error: e.message }, e.status);
  if (e instanceof ProjectsError) {
    const status = ({ invalid: 400, not_found: 404, not_allowed: 409, limit: 409, refused_file: 400, no_credits: 409 } as Record<string, number>)[e.code];
    if (status === 404) return json({ error: 'Not found.' }, 404);
    if (status) return json({ error: plain(e.message) }, status);
  }
  if (e instanceof PaymentsError) {
    if (e.code === 'already_subscribed') return json({ error: 'You already have the plan.' }, 409);
    if (e.code === 'no_paid_plan') return json({ error: 'Extra credits can be bought on the plan only.' }, 409);
    if (e.code === 'not_found') return json({ error: 'Not found.' }, 404);
  }
  if (e instanceof CreditsError && e.code === 'invalid') return json({ error: 'That request was not valid.' }, 400);
  console.error(JSON.stringify({ event: 'web.error', name: (e as Error)?.name, error: String((e as Error)?.message ?? e).slice(0, 300) }));
  return json({ error: 'Something went wrong on our side. Please try again.' }, 500);
}

/** A back-end message made readable: setting names in capitals are left out. */
function plain(m: string): string {
  return m.replace(/\s*\(([A-Z_]{3,})\)/g, '').replace(/^./, (c) => c.toUpperCase());
}

/** Runs a route body for a signed-in creator: 401 with no data when there is no session (REQ-PROD-39). */
export async function asCreator(fn: (c: Creator) => Promise<Response>): Promise<Response> {
  try {
    const c = await requireCreator();
    return await fn(c);
  } catch (e) {
    return errorResponse(e);
  }
}

/** The same, for a route that changes something: the origin is checked first. */
export async function asCreatorChanging(req: Request, fn: (c: Creator) => Promise<Response>): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    return errorResponse(e);
  }
  return asCreator(fn);
}

/** A JSON body, at most `max` bytes, an object. */
export async function readJson(req: Request, max = 64 * 1024): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers.get('content-type') ?? '')) throw new HttpError(415, 'Send JSON.');
  const raw = await req.arrayBuffer();
  if (raw.byteLength > max) throw new HttpError(413, 'Too large.');
  try {
    const v = JSON.parse(new TextDecoder().decode(raw) || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'Not a JSON object.');
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
