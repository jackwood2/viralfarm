// Who is asking (REQ-PROD-39, 40, REQ-TECH-91, 92). The creator is taken ONLY from the verified Supabase session:
// auth.getClaims() checks the access token's signature against the project's published keys (or asks Auth when it
// cannot), and its `sub` is the Supabase user's id. Nothing the browser sends names the creator.
//
// REQ-TECH-92: the creator account is one Supabase user; its row in public.creators is made on the first request with a
// session, whichever sign-in method was used, once even under concurrent requests (unique user_id, insert ... on conflict
// do nothing, then read). Its balance starts at zero: the sum of no credit entries (lib/credits' balance()).
import { pool } from './db';
import { supabaseServer } from './supabase';

export interface Creator {
  userId: string;
  email: string | null;
  creatorId: string;
}

export class Unauthenticated extends Error {
  constructor() {
    super('not signed in');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signed-in Supabase user, verified; null when there is no valid session. */
export async function signedInUser(): Promise<{ userId: string; email: string | null } | null> {
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.getClaims();
  if (error || !data?.claims) return null;
  const sub = data.claims.sub;
  if (typeof sub !== 'string' || !UUID.test(sub)) return null;
  if (data.claims.role !== 'authenticated') return null;
  return { userId: sub.toLowerCase(), email: typeof data.claims.email === 'string' ? data.claims.email : null };
}

/** The creator account of a Supabase user, made on first use (concurrent-safe). */
export async function ensureCreator(userId: string): Promise<string> {
  if (!UUID.test(userId)) throw new Error('not a user id');
  const db = pool();
  const made = await db.query(`insert into public.creators (user_id) values ($1) on conflict (user_id) do nothing returning id`, [userId]);
  if (made.rows.length) return made.rows[0].id as string;
  const found = await db.query(`select id from public.creators where user_id = $1`, [userId]);
  if (!found.rows.length) throw new Error('the creator account could not be made');
  return found.rows[0].id as string;
}

/**
 * The creator account of a user, remembered in this process for CREATOR_CACHE_MS (the row never changes once made: a
 * user's creator id is fixed), so a page that polls costs no database work to say who is asking. The session itself is
 * verified on every request (signedInUser).
 */
const known = new Map<string, { creatorId: string; at: number }>();
const CREATOR_CACHE_MS = 5 * 60_000;
export async function creatorFor(userId: string): Promise<string> {
  const now = Date.now();
  const hit = known.get(userId);
  if (hit && hit.at > now - CREATOR_CACHE_MS) return hit.creatorId;
  const creatorId = await ensureCreator(userId);
  if (known.size > 50_000) known.clear();
  known.set(userId, { creatorId, at: now });
  return creatorId;
}

/** The signed-in creator, or throws Unauthenticated. Every page and API route but the exceptions of REQ-PROD-39 calls it. */
export async function requireCreator(): Promise<Creator> {
  const u = await signedInUser();
  if (!u) throw new Unauthenticated();
  return { ...u, creatorId: await creatorFor(u.userId) };
}
