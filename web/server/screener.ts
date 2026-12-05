// Screening (REQ-PROD-68) from the web server: lib/projects' sendInput needs a Screener; the real one (lib/screening's
// GatewayScreener) needs the model gateway, which holds the model provider's key. The web server holds no provider key:
// it asks the worker's screening service (tools/worker/run-worker.ts), on a private address, with a shared secret. The
// pictures are sent as bytes, so the two processes need not share a folder. A failure to reach it is NOT a refusal:
// lib/projects records the input as failed and tells the team; the creator may send again.
import fs from 'node:fs';
import path from 'node:path';
import { ScreeningUnavailable, type Screener, type ScreeningRequest, type ScreeningVerdict } from '@backend/projects';
import { config } from './config';

/**
 * SCREENING_URL may name several workers' screening services, separated by commas (chaos finding 7: the app named ONE
 * worker's, so every new send depended on that one worker). Each send starts at the next address in turn and goes on
 * to the next only when the request certainly never reached a screener: the connection was refused or could not be
 * made, or the worker answered 503 (starting, stopping, or its database away). A request that may have been screened
 * (sent, then no answer) is not sent again elsewhere: a screening call is charged, and is never charged twice.
 */
export function screeningAddresses(raw: string): string[] {
  return raw.split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
}
let nextAddress = 0;

/** The fetch failed before anything was sent (no connection was made). */
function neverSent(e: unknown): boolean {
  const code = (e as { cause?: { code?: string } })?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EAI_AGAIN' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

export class ServiceScreener implements Screener {
  async screen(req: ScreeningRequest): Promise<ScreeningVerdict> {
    const c = config();
    const images = req.images.map((i) => ({ id: i.id, ext: path.extname(i.path).slice(1).toLowerCase(), base64: fs.readFileSync(i.path).toString('base64') }));
    const addresses = screeningAddresses(c.screeningUrl);
    const start = nextAddress++ % Math.max(1, addresses.length);
    const body = JSON.stringify({ projectId: req.projectId, creatorId: req.creatorId, inputId: req.inputId, texts: req.texts, images });
    let r: Response | null = null;
    let last: unknown = null;
    for (let i = 0; i < addresses.length; i++) {
      const base = addresses[(start + i) % addresses.length];
      try {
        r = await fetch(`${base}/screen`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${c.screeningSecret}` },
          body,
          signal: AbortSignal.timeout(180_000),
        });
      } catch (e) {
        if (neverSent(e) && i < addresses.length - 1) { last = e; continue; }
        throw e;
      }
      if (r.status === 503 && i < addresses.length - 1) { await r.body?.cancel().catch(() => {}); continue; }
      break;
    }
    if (!r) throw (last ?? new Error('no screening service is named (SCREENING_URL)'));
    if (!r.ok) throw new Error(`the screening service answered ${r.status}`);
    const v = (await r.json()) as { allowed?: boolean; reason?: string; unavailable?: 'failed' | 'no_credits' };
    if (v.unavailable) throw new ScreeningUnavailable('screening could not decide', v.unavailable);
    if (v.allowed === true) return { allowed: true, reason: typeof v.reason === 'string' ? v.reason : undefined };
    if (v.allowed === false && typeof v.reason === 'string' && v.reason) return { allowed: false, reason: v.reason };
    throw new Error('the screening service gave no verdict');
  }
}
