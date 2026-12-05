// REQ-TECH-90 on this machine: the local-folder store's stand-in for Supabase Storage's signed links, so the web app
// hands out links the same way whichever store it runs on (lib/projects' videoLink / referenceLink sign them, count them,
// and give them out only after the ownership check). A link is an address of the app (`base`, e.g. /api/media/file)
// carrying an opaque token: the object's key and its expiry, signed with HMAC-SHA256 (MEDIA_LINK_SECRET). Like a
// Supabase link it is a bearer link: it works for whoever holds it until it expires, then fails. The app's route opens
// it with openLocalLink and serves the object from the store. Not for production: the real store signs its own.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { MissingObjectError, assertKey, type LocalDirProjectStore, type MediaLink, type MediaLinkSigner } from './store';
import { ProjectsError } from './errors';

export interface LocalLinkSignerOptions {
  store: LocalDirProjectStore;
  /** At least 32 characters. */
  secret: string;
  /** The address the token is appended to (`?t=`), e.g. `/api/media/file`. */
  base: string;
  now?: () => number;
}

function mac(secret: string, body: string): string {
  return createHmac('sha256', secret).update(`viralfarm-local-link\n${body}`).digest('base64url');
}

export class LocalLinkSigner implements MediaLinkSigner {
  constructor(private readonly o: LocalLinkSignerOptions) {
    if (typeof o.secret !== 'string' || o.secret.length < 32) throw new ProjectsError('the local link signer needs a secret of at least 32 characters', 'config');
  }

  async signLink(key: string, seconds: number): Promise<MediaLink> {
    assertKey(key);
    if (!Number.isSafeInteger(seconds) || seconds < 1) throw new ProjectsError('a link lives a whole number of seconds, at least 1', 'invalid');
    if (!(await this.o.store.has(key))) throw new MissingObjectError(key);
    const expires = Math.floor((this.o.now?.() ?? Date.now()) / 1000) + seconds;
    const body = Buffer.from(JSON.stringify({ k: key, e: expires })).toString('base64url');
    const sep = this.o.base.includes('?') ? '&' : '?';
    return { url: `${this.o.base}${sep}t=${body}.${mac(this.o.secret, body)}`, expiresAt: new Date(expires * 1000).toISOString() };
  }
}

/** Opens a token from a local link: the object's key, or why not (malformed, tampered, expired). */
export function openLocalLink(secret: string, token: string | null, nowMs = Date.now()): { ok: true; key: string } | { ok: false; why: 'malformed' | 'refused' | 'expired' } {
  if (typeof token !== 'string' || token.length > 2000) return { ok: false, why: 'malformed' };
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return { ok: false, why: 'malformed' };
  const want = Buffer.from(mac(secret, m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, why: 'refused' };
  let parsed: { k?: unknown; e?: unknown };
  try { parsed = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return { ok: false, why: 'malformed' }; }
  if (typeof parsed.k !== 'string' || !Number.isSafeInteger(parsed.e)) return { ok: false, why: 'malformed' };
  try { assertKey(parsed.k); } catch { return { ok: false, why: 'malformed' }; }
  if (Math.floor(nowMs / 1000) > (parsed.e as number)) return { ok: false, why: 'expired' };
  return { ok: true, key: parsed.k };
}
