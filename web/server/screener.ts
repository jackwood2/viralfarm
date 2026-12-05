// Screening (REQ-PROD-68) from the web server: lib/projects' sendInput needs a Screener; the real one (lib/screening's
// GatewayScreener) needs the model gateway, which holds the model provider's key. The web server holds no provider key:
// it asks the worker's screening service (tools/worker/run-worker.ts), on a private address, with a shared secret. The
// pictures are sent as bytes, so the two processes need not share a folder. A failure to reach it is NOT a refusal:
// lib/projects records the input as failed and tells the team; the creator may send again.
import fs from 'node:fs';
import path from 'node:path';
import { ScreeningUnavailable, type Screener, type ScreeningRequest, type ScreeningVerdict } from '@backend/projects';
import { config } from './config';

export class ServiceScreener implements Screener {
  async screen(req: ScreeningRequest): Promise<ScreeningVerdict> {
    const c = config();
    const images = req.images.map((i) => ({ id: i.id, ext: path.extname(i.path).slice(1).toLowerCase(), base64: fs.readFileSync(i.path).toString('base64') }));
    const r = await fetch(`${c.screeningUrl}/screen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c.screeningSecret}` },
      body: JSON.stringify({ projectId: req.projectId, creatorId: req.creatorId, inputId: req.inputId, texts: req.texts, images }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!r.ok) throw new Error(`the screening service answered ${r.status}`);
    const v = (await r.json()) as { allowed?: boolean; reason?: string; unavailable?: 'failed' | 'no_credits' };
    if (v.unavailable) throw new ScreeningUnavailable('screening could not decide', v.unavailable);
    if (v.allowed === true) return { allowed: true, reason: typeof v.reason === 'string' ? v.reason : undefined };
    if (v.allowed === false && typeof v.reason === 'string' && v.reason) return { allowed: false, reason: v.reason };
    throw new Error('the screening service gave no verdict');
  }
}
