// POST /api/stripe/webhook: Stripe's signed notices, handled by lib/payments' own receiver (createStripeWebhookHandler).
// It needs the RAW body (the signature is over the exact bytes): the body is read here as bytes, untouched, and handed
// to the receiver as a Node request; its answer is passed back as is. No session: the signature is the proof
// (REQ-PROD-39's exception). No origin check: Stripe is not one of our pages.
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createStripeWebhookHandler } from '@backend/payments';
import { webhookDeps } from '@/server/payments';

export const dynamic = 'force-dynamic';

const MAX = 1024 * 1024;

export async function POST(req: Request): Promise<Response> {
  const declared = Number(req.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > MAX) return Response.json({ error: 'body too large' }, { status: 413 });
  const body = Buffer.from(await req.arrayBuffer());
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
  return new Response(out, { status, headers: { 'content-type': 'application/json', ...headers, 'cache-control': 'no-store' } });
}
