// REQ-PROD-83 (docs/RTM.md): signed out, / answers the landing page at the same address with the page's content security
// policy and no policy violation; its Log in links go to /sign-in, which loads; Start free and the idea box go to /sign-up;
// signed in, / shows the creator's projects.
//
// The built web app in Chrome (tests/helpers/web-app.ts: local Postgres and the Auth stand-in).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWebApp, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod83', { worker: 'none' }); }, 600_000);
afterAll(async () => { await h?.close(); });

describe('REQ-PROD-83: the public landing page', () => {
  it('signed out, / is the landing page itself (no redirect), under the page policy with a nonce', async () => {
    const r = await fetch(`${h.url}/`, { redirect: 'manual' });
    expect(r.status).toBe(200);
    const csp = r.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(csp).toContain(`style-src 'self'`);
    const html = await r.text();
    expect(html).toContain('Type one idea. Get a');
    expect(html).not.toMatch(/\sstyle="/);
  });

  it('in a browser: no violation, the script runs, Log in opens sign-in and the calls to action open sign-up', async () => {
    const ctx = await h.context();
    await ctx.addInitScript(() => {
      (window as any).__violations = [];
      document.addEventListener('securitypolicyviolation', (e) => (window as any).__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    const page = await ctx.newPage();
    const violations: string[] = [];
    page.on('console', (m) => { if (/Content.Security.Policy|Refused to/i.test(m.text())) violations.push(m.text()); });
    await page.goto('/');
    expect(new URL(page.url()).pathname).toBe('/');
    // The page's script ran: it marks the document for the scene transitions and draws the voice track.
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('tx'))).toBe(true);
    expect(await page.locator('#wave rect').count()).toBeGreaterThan(0);

    const logIns = page.getByRole('link', { name: 'Log in' });
    expect(await logIns.count()).toBe(2);
    for (const href of await logIns.evaluateAll((as) => as.map((a) => a.getAttribute('href')))) expect(href).toBe('/sign-in');
    expect(await page.getByRole('link', { name: 'Start free' }).getAttribute('href')).toBe('/sign-up');
    expect(await page.locator('form.cw-prompt').getAttribute('action')).toBe('/sign-up');

    const fromPage = await page.evaluate(() => (window as any).__violations as string[]);
    expect([...violations, ...fromPage]).toEqual([]);

    await logIns.first().click();
    await page.waitForURL('**/sign-in');
    expect(await page.getByRole('heading', { level: 1 }).textContent()).toContain('Sign in');
  });

  it('signed in, / is the creator\'s projects, not the landing page', async () => {
    const s = await h.signedIn();
    await s.page.goto('/');
    expect(await s.page.getByRole('heading', { level: 1 }).textContent()).toContain('Your projects');
    expect(await s.page.content()).not.toContain('Type one idea. Get a');
  });
});
