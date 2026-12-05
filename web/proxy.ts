// Runs before every request (Next.js "proxy", formerly middleware), as Supabase's guide for Next.js server-side auth
// sets it up: it refreshes the session cookies with auth.getClaims(), which verifies the access token.
//
// REQ-PROD-39: a signed-out visitor asking for any app page is sent to sign-in (but / shows the landing page, REQ-PROD-84), and any API route answers 401 with no
// data. The exceptions: the sign-in, sign-up, forgot-password and reset-password pages, the sign-in service's routes under
// /auth/ (callback, sign-in, sign-up, reset, sign-out), and Stripe's webhook (it proves itself by its signature).
// Every route checks the session again itself (web/server/session.ts): this is the first gate, not the only one.
//
// It also sets the security headers of every page and route (server/headers.ts): a content security policy with a fresh
// nonce per request (Next.js reads the nonce from the policy on the request and gives it to the scripts it puts in the
// page), HSTS, no-sniff, frame denial, the referrer policy, and no caching.
import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { API_CSP, contentSecurityPolicy, NO_STORE, STATIC_SECURITY_HEADERS, supabaseOrigin } from './server/headers';
import { isTeam, isTeamPagePath } from './server/team/members';

/**
 * REQ-PROD-79: the team's pages are served at /team/... to the people named in TEAM_MEMBERS only, by a rewrite to where
 * they are built (app/vfteam/...). For anyone else nothing is rewritten, and /team/... is an address no page has: the
 * answer is Next's own answer for an address that does not exist, byte for byte (but its per-request nonce).
 */
const TEAM_PAGES_BUILT_AT = '/vfteam';

/**
 * REQ-PROD-84: a signed-out visitor at / is shown the public landing page, built at app/welcome, by a rewrite (the
 * address stays /). A signed-in creator at / gets their projects as before.
 */
const LANDING_BUILT_AT = '/welcome';

const PUBLIC_PAGES = new Set(['/sign-in', '/sign-up', '/forgot-password', '/reset-password', LANDING_BUILT_AT]);
const PUBLIC_PREFIXES = ['/auth/'];
// The health routes (chaos finding 5) answer an outside monitor: ok / not ok and the build's id, nothing else.
const PUBLIC_API = new Set(['/api/stripe/webhook', '/api/health', '/api/health/system']);

function isPublic(pathname: string): boolean {
  return PUBLIC_PAGES.has(pathname) || PUBLIC_API.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

function secured<T extends Response>(r: T, csp: string, pathname: string): T {
  // An API route's answer is data or a file, never a page: the strictest policy (the routes set the same: server/http.ts).
  r.headers.set('content-security-policy', pathname.startsWith('/api/') ? API_CSP : csp);
  for (const [k, v] of STATIC_SECURITY_HEADERS) r.headers.set(k, v);
  r.headers.set('cache-control', NO_STORE);
  return r;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64');
  const appOrigin = process.env.APP_ORIGIN?.trim() ?? '';
  const csp = contentSecurityPolicy({ nonce, supabase: supabaseOrigin(), https: appOrigin.startsWith('https://'), dev: process.env.NODE_ENV === 'development' });
  // The request goes on with the policy in its headers: that is where Next.js finds the nonce.
  const forward = () => {
    const headers = new Headers(request.headers);
    headers.set('content-security-policy', csp);
    return NextResponse.next({ request: { headers } });
  };

  // The webhook's raw body and headers go to its route untouched; no session is read for it.
  if (PUBLIC_API.has(pathname)) return secured(forward(), csp, pathname);

  let response = forward();
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY)?.trim();
  let signedIn = false;
  let claims: { sub?: unknown; email?: unknown } | null = null;
  if (url && key) {
    const supabase = createServerClient(url, key, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = forward();
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
          Object.entries(headers ?? {}).forEach(([k, v]) => response.headers.set(k, v));
        },
      },
    });
    // Nothing between createServerClient and getClaims (Supabase's guide).
    const { data } = await supabase.auth.getClaims();
    signedIn = Boolean(data?.claims?.sub) && data?.claims?.role === 'authenticated';
    claims = signedIn ? (data?.claims as { sub?: unknown; email?: unknown }) : null;
  }

  // The team's pages, for a signed-in person on the team (and only then): served from where they are built.
  if (signedIn && isTeamPagePath(pathname) && isTeam(String(claims?.sub ?? ''), typeof claims?.email === 'string' ? claims.email : null)) {
    const to = request.nextUrl.clone();
    to.pathname = `${TEAM_PAGES_BUILT_AT}${pathname.slice('/team'.length)}`;
    const headers = new Headers(request.headers);
    headers.set('content-security-policy', csp);
    const r = NextResponse.rewrite(to, { request: { headers } });
    response.cookies.getAll().forEach((c) => r.cookies.set(c));
    return secured(r, csp, pathname);
  }

  if (!signedIn && pathname === '/') {
    const to = request.nextUrl.clone();
    to.pathname = LANDING_BUILT_AT;
    const headers = new Headers(request.headers);
    headers.set('content-security-policy', csp);
    const r = NextResponse.rewrite(to, { request: { headers } });
    response.cookies.getAll().forEach((c) => r.cookies.set(c));
    return secured(r, csp, pathname);
  }

  if (signedIn || isPublic(pathname)) return secured(response, csp, pathname);

  let denied: NextResponse;
  if (pathname.startsWith('/api/')) {
    denied = NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  } else {
    const to = request.nextUrl.clone();
    to.pathname = '/sign-in';
    to.search = '';
    if (pathname !== '/') to.searchParams.set('next', pathname);
    denied = NextResponse.redirect(to);
  }
  // Keep any cookie the refresh changed (a cleared session, for one).
  response.cookies.getAll().forEach((c) => denied.cookies.set(c));
  return secured(denied, csp, pathname);
}

// Every path but Next's static files, and only requests WITHOUT a body: a request with one (any POST of our pages, Stripe's
// notices) goes straight to its route, which checks the origin, the session and the body's size itself (server/http.ts),
// and sets the same security headers (server/headers.ts). Why: server/bodies.ts.
export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'content-length' },
        { type: 'header', key: 'transfer-encoding' },
      ],
    },
  ],
};
