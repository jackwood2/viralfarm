// REQ-TECH-09 (docs/RTM.md): the app is deployed at a public HTTPS address. This smoke test runs against that address,
// given in DEPLOY_URL (for example https://example.vercel.app), and is skipped when DEPLOY_URL is unset, so the normal
// test run never reaches for the network.
//
//   DEPLOY_URL=https://<the public address> npx vitest run tests/req-tech-09.smoke.ts
//
// It proves two things and nothing else: the sign-in page loads over HTTPS, and an API route answers.
//
// /api/health answers 200 {ok: true} when the web server reaches the database, and 503 {ok: false} when it does not
// (web/app/api/health/route.ts). Right after the first deploy the database settings may not be in place yet, and the
// route is still answering, so the default check accepts either pair. Set DEPLOY_REQUIRE_HEALTHY=1 to demand 200 and
// ok: true once the database is set up.
import { describe, expect, it } from 'vitest';

const raw = process.env.DEPLOY_URL?.trim() ?? '';
const requireHealthy = process.env.DEPLOY_REQUIRE_HEALTHY === '1';

function base(): URL {
  const url = new URL(raw);
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  return url;
}

describe.skipIf(raw === '')('REQ-TECH-09: the deployed app answers at a public HTTPS address', () => {
  it('the address is HTTPS', () => {
    expect(base().protocol).toBe('https:');
  });

  it('the sign-in page loads over HTTPS', async () => {
    const res = await fetch(new URL('/sign-in', base()), { redirect: 'manual' });
    expect(res.status).toBe(200);
    expect(res.url.startsWith('https://')).toBe(true);
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(await res.text()).toContain('Sign in to ViralFarm');
  });

  it('an API route answers: /api/health', async () => {
    const res = await fetch(new URL('/api/health', base()), { redirect: 'manual' });
    expect(res.headers.get('content-type') ?? '').toContain('application/json');
    const body = (await res.json()) as { ok?: unknown; build?: unknown };
    expect(typeof body.ok).toBe('boolean');
    expect(res.status).toBe(body.ok ? 200 : 503);
    if (requireHealthy) {
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
    }
  });
});
