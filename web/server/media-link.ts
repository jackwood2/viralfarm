// REQ-PROD-75, REQ-TECH-90: the latest video and the reference pictures are reached only through a link that works for
// a short time (MEDIA_LINK_SECONDS) and only for the creator it was made for.
//
// ============================== SEAM: the signed link ==============================
// lib/projects' own signed links (videoLink / referenceLink, signed by its Supabase Storage store) are being added by
// another agent and are not committed. Until they are, the link is made HERE: an address on this app, carrying the
// project, the file and an expiry, with an HMAC-SHA256 over them AND the creator's id (MEDIA_LINK_SECRET). The media
// route (app/api/media/...) recomputes the HMAC with the id of the creator signed in, so the link fails for anyone else,
// and after its time; the bytes come from lib/projects' readVideo / readReference, which check ownership again.
// To switch: make videoLinkFor / referenceLinkFor return lib/projects' videoLink(...).url / referenceLink(...).url.
// ===================================================================================
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config';

export type MediaKind = 'video' | 'reference';

function mac(kind: MediaKind, creatorId: string, projectId: string, fileId: string, expires: number): string {
  return createHmac('sha256', config().mediaSecret).update(`${kind}\n${creatorId}\n${projectId}\n${fileId}\n${expires}`).digest('base64url');
}

export interface SignedLink {
  url: string;
  expiresAt: string;
}

function link(kind: MediaKind, creatorId: string, projectId: string, fileId: string, nowMs = Date.now()): SignedLink {
  const expires = Math.floor(nowMs / 1000) + config().mediaSeconds;
  const q = new URLSearchParams({ p: projectId, f: fileId, e: String(expires), s: mac(kind, creatorId, projectId, fileId, expires) });
  return { url: `/api/media/${kind}?${q}`, expiresAt: new Date(expires * 1000).toISOString() };
}

export const videoLinkFor = (creatorId: string, projectId: string, fileId: string): SignedLink => link('video', creatorId, projectId, fileId);
export const referenceLinkFor = (creatorId: string, projectId: string, referenceId: string): SignedLink => link('reference', creatorId, projectId, referenceId);

/** Checks a link's signature for the creator signed in, and its expiry. Returns the project and file, or why not. */
export function checkLink(
  kind: MediaKind,
  creatorId: string,
  q: URLSearchParams,
  nowMs = Date.now(),
): { ok: true; projectId: string; fileId: string } | { ok: false; why: 'malformed' | 'expired' | 'not_yours' } {
  const p = q.get('p') ?? '';
  const f = q.get('f') ?? '';
  const e = Number(q.get('e'));
  const s = q.get('s') ?? '';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (!uuid.test(p) || !uuid.test(f) || !Number.isSafeInteger(e) || !/^[A-Za-z0-9_-]{43}$/.test(s)) return { ok: false, why: 'malformed' };
  const want = Buffer.from(mac(kind, creatorId, p, f, e));
  const got = Buffer.from(s);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, why: 'not_yours' };
  if (Math.floor(nowMs / 1000) > e) return { ok: false, why: 'expired' };
  return { ok: true, projectId: p, fileId: f };
}
