// Runs before every request (Next.js "proxy", formerly middleware), as Supabase's guide for Next.js server-side auth
// sets it up: it refreshes the session cookies with auth.getClaims(), which verifies the access token.
//
// REQ-PROD-39: a signed-out visitor asking for any app page is sent to sign-in, and any API route answers 401 with no
// data. The exceptions: the sign-in, sign-up, forgot-password and reset-password pages, the sign-in service's routes under
// /auth/ (callback, sign-in, sign-up, reset, sign-out), and Stripe's webhook (it proves itself by its signature).
// Every route checks the session again itself (web/server/session.ts): this is the first gate, not the only one.
import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

const PUBLIC_PAGES = new Set(['/sign-in', '/sign-up', '/forgot-password', '/reset-password']);
const PUBLIC_PREFIXES = ['/auth/'];
const PUBLIC_API = new Set(['/api/stripe/webhook']);

function isPublic(pathname: string): boolean {
  return PUBLIC_PAGES.has(pathname) || PUBLIC_API.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // The webhook's raw body and headers go to its route untouched; no session is read for it.
  if (PUBLIC_API.has(pathname)) return NextResponse.next({ request });

  let response = NextResponse.next({ request });
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY)?.trim();
  let signedIn = false;
  if (url && key) {
    const supabase = createServerClient(url, key, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
          Object.entries(headers ?? {}).forEach(([k, v]) => response.headers.set(k, v));
        },
      },
    });
    // Nothing between createServerClient and getClaims (Supabase's guide).
    const { data } = await supabase.auth.getClaims();
    signedIn = Boolean(data?.claims?.sub) && data?.claims?.role === 'authenticated';
  }

  if (signedIn || isPublic(pathname)) return response;

  let denied: NextResponse;
  if (pathname.startsWith('/api/')) {
    denied = NextResponse.json({ error: 'Please sign in.' }, { status: 401, headers: { 'cache-control': 'private, no-store' } });
  } else {
    const to = request.nextUrl.clone();
    to.pathname = '/sign-in';
    to.search = '';
    if (pathname !== '/') to.searchParams.set('next', pathname);
    denied = NextResponse.redirect(to);
  }
  // Keep any cookie the refresh changed (a cleared session, for one).
  response.cookies.getAll().forEach((c) => denied.cookies.set(c));
  return denied;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
