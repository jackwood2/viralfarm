// The security headers of every answer the app gives (item 7 of docs/handover/fix-web-payments.md). Set by the proxy
// (web/proxy.ts) on every page and route, with a fresh nonce per request; the files under /_next/static get the ones
// that do not need a nonce from next.config.ts.
//
// The content security policy, directive by directive, and why:
//   default-src 'self'                  anything not named below: this app only
//   script-src 'self' 'nonce-<n>' 'strict-dynamic'
//                                       Next.js puts inline scripts in each page (the data React needs to start); it gives
//                                       each the request's nonce (it reads it from this header on the request). No other
//                                       inline script runs. 'strict-dynamic': a script with the nonce may load Next's own
//                                       chunks. No 'unsafe-inline', no 'unsafe-eval' (only under `next dev`, which needs
//                                       eval for its reloading)
//   style-src 'self'                    the one stylesheet (app/globals.css, a file); no inline style anywhere
//   img-src 'self'                      the app shows no picture from elsewhere
//   media-src 'self' <SUPABASE_URL>     the video: this app's own link (the local store) or Supabase Storage's signed
//                                       link, which is on the project's address (REQ-PROD-75)
//   connect-src 'self' <SUPABASE_URL>   the pages' calls to our routes; the browser's Supabase client (the Google
//                                       button) talks to Supabase Auth on the project's address
//   font-src 'self', manifest-src 'self'
//   frame-src 'none', object-src 'none' nothing embedded
//   frame-ancestors 'none'              no other site may frame the app (with X-Frame-Options: DENY for older browsers)
//   base-uri 'none'                     no <base> can redirect relative addresses
//   form-action 'self'                  the sign-out form posts to /auth/signout only
//   upgrade-insecure-requests           when APP_ORIGIN is https
// Stripe is not named: the app loads nothing from Stripe (no Stripe.js); the browser is SENT to Stripe's hosted pages
// (checkout.stripe.com, billing.stripe.com) by a top-level navigation, which a content security policy does not govern.
// Google sign-in is the same: a navigation to Supabase Auth, then to Google.

/** The project's Supabase address as an origin, or null when unset or not a URL. */
export function supabaseOrigin(url = process.env.SUPABASE_URL): string | null {
  try {
    return url ? new URL(url.trim()).origin : null;
  } catch {
    return null;
  }
}

export function contentSecurityPolicy(o: { nonce: string; supabase: string | null; https: boolean; dev?: boolean }): string {
  const sb = o.supabase ? ` ${o.supabase}` : '';
  return [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${o.nonce}' 'strict-dynamic'${o.dev ? ` 'unsafe-eval'` : ''}`,
    `style-src 'self'`,
    `img-src 'self'`,
    `media-src 'self'${sb}`,
    `connect-src 'self'${sb}`,
    `font-src 'self'`,
    `manifest-src 'self'`,
    `frame-src 'none'`,
    `object-src 'none'`,
    `frame-ancestors 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    ...(o.https ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** The policy of an API route's JSON answer (data, never a page): nothing may load, nothing may frame it. */
export const API_CSP = `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

/** The headers every answer carries besides the policy (also on static files: next.config.ts). */
export const STATIC_SECURITY_HEADERS: [string, string][] = [
  ['x-content-type-options', 'nosniff'],
  ['x-frame-options', 'DENY'],
  ['referrer-policy', 'same-origin'],
  // Browsers act on it only over HTTPS (and ignore it over plain HTTP, as on this machine). Two years; subdomains too.
  ['strict-transport-security', 'max-age=63072000; includeSubDomains'],
];

/** Pages and routes: every one is personal or about signing in, so none may be kept by a browser or a shared cache. */
export const NO_STORE = 'private, no-store';
