// Supabase Auth on the server, as Supabase's guide for Next.js server-side auth sets it up
// (supabase.com/docs/guides/auth/server-side/creating-a-client, read 2026-12-05): the session lives in cookies, read and
// written through Next's cookies(); the proxy (web/proxy.ts) refreshes it on each request. Only the project's address
// and its publishable key are used here: the server has no Auth admin key at all.
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { config } from './config';

export async function supabaseServer() {
  const cookieStore = await cookies();
  const c = config();
  return createServerClient(c.supabaseUrl, c.publishableKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        } catch {
          // Called from a Server Component, which cannot write cookies; the proxy refreshes the session instead.
        }
      },
    },
  });
}

/** Whether Google sign-in is switched on in the Supabase project: Auth's public settings, `external.google`. */
export async function googleEnabled(): Promise<boolean> {
  const c = config();
  try {
    const r = await fetch(`${c.supabaseUrl}/auth/v1/settings`, { headers: { apikey: c.publishableKey }, cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!r.ok) return false;
    const s = (await r.json()) as { external?: Record<string, unknown> };
    return s.external?.google === true;
  } catch {
    return false;
  }
}
