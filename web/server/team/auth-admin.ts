// REQ-PROD-79: finding a creator by the email they sign in with. Emails live in Supabase Auth, not in our tables (a
// creator row holds the Auth user's id only, REQ-TECH-92), so the team's page asks Auth's admin API, with the secret key
// (SUPABASE_SERVICE_ROLE_KEY), which the server alone holds. Without that key the page finds creators by id only.
// Only the team's code path uses this (web/server/team/access.ts).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function admin(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || process.env.SUPABASE_SECRET_KEY?.trim();
  return url && key ? { url, key } : null;
}

export const emailLookupAvailable = (): boolean => admin() !== null;

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const a = admin();
  if (!a) return { status: 0, body: null };
  const r = await fetch(`${a.url}/auth/v1${path}`, { headers: { apikey: a.key, authorization: `Bearer ${a.key}` }, signal: AbortSignal.timeout(15_000) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/** The Auth user id whose email is exactly `email` (any case), or null. Asks for the matching page first, then pages on. */
export async function userIdByEmail(email: string): Promise<string | null> {
  const want = email.trim().toLowerCase();
  if (!want.includes('@')) return null;
  for (let page = 1; page <= 50; page++) {
    const r = await get(`/admin/users?page=${page}&per_page=200&filter=${encodeURIComponent(want)}`);
    if (r.status !== 200) return null;
    const users = ((r.body as { users?: { id?: string; email?: string }[] } | null)?.users ?? []);
    const hit = users.find((u) => typeof u.email === 'string' && u.email.toLowerCase() === want && typeof u.id === 'string' && UUID.test(u.id));
    if (hit) return hit.id!.toLowerCase();
    if (users.length < 200) return null;
  }
  return null;
}

/** The email of an Auth user, or null (no key, no such user). */
export async function emailOfUser(userId: string): Promise<string | null> {
  if (!UUID.test(userId)) return null;
  const r = await get(`/admin/users/${userId}`);
  const e = (r.body as { email?: unknown } | null)?.email;
  return r.status === 200 && typeof e === 'string' ? e : null;
}
