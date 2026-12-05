// POST /api/stripe/webhook: Stripe's signed notices, handled by lib/payments' own receiver (createStripeWebhookHandler).
// It needs the RAW body (the signature is over the exact bytes): the body is read here as bytes, untouched, and handed
// to the receiver as a Node request; its answer is passed back as is. No session: the signature is the proof
// (REQ-PROD-39's exception). No origin check: Stripe is not one of our pages.
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createStripeWebhookHandler } from '@backend/payments';
import { webhookDeps } from '@/server/payments';
import { ANSWER_HEADERS, HttpError, json, readBody } from '@/server/http';

export const dynamic = 'force-dynamic';

const MAX = 1024 * 1024;

export async function POST(req: Request): Promise<Response> {
  // At most 1 MiB, read as it arrives (a body without a length is cut off as soon as it passes the limit).
  let body: Buffer;
  try {
    body = await readBody(req, MAX);
  } catch (e) {
    if (e instanceof HttpError && e.status === 413) return json({ error: 'body too large' }, 413, { connection: 'close' });
    throw e;
  }
  const nodeReq = Readable.from(body.length ? [body] : []) as unknown as IncomingMessage;
  Object.assign(nodeReq, { method: 'POST', url: '/api/stripe/webhook', headers: Object.fromEntries([...req.headers.entries()]) });

  let status = 500;
  let headers: Record<string, string> = {};
  let out = '';
  const res: { headersSent: boolean; writeHead(s: number, h?: Record<string, string>): unknown; end(chunk?: string | Buffer): unknown } = {
    headersSent: false,
    writeHead(s, h) {
      status = s;
      headers = { ...(h ?? {}) };
      res.headersSent = true;
      return res;
    },
    end(chunk) {
      if (chunk !== undefined) out += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      return res;
    },
  };
  const nodeRes = res as unknown as ServerResponse;
  await createStripeWebhookHandler(webhookDeps())(nodeReq, nodeRes);
  return new Response(out, { status, headers: { ...headers, ...ANSWER_HEADERS, 'content-type': 'application/json' } });
}
