// REQ-TECH-92 (docs/RTM.md): first sign-in creates one account row and a zero balance, once under concurrent requests;
// the other method with the same verified email reaches the same account.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { balance } from '../lib/credits';
import { startWebApp, WEB, type WebApp } from './helpers/web-app';

// Supabase's own SSR package, as the app uses it, to make a real session cookie outside a browser.
const requireWeb = createRequire(path.join(WEB, 'package.json'));
const { createServerClient } = requireWeb('@supabase/ssr') as typeof import('../web/node_modules/@supabase/ssr');

let h: WebApp;
beforeAll(async () => { h = await startWebApp('tech92', { worker: 'none' }); }, 600_000);
afterAll(async () => { await h?.close(); });

async function sessionCookie(email: string, password: string): Promise<string> {
  const jar = new Map<string, string>();
  const supabase = createServerClient(h.auth.url, 'sb_publishable_standin_for_tests_only', {
    cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (cs) => cs.forEach((c) => jar.set(c.name, c.value)) },
  });
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
}

describe('REQ-TECH-92: one Supabase user, one creator account', () => {
  it('the first requests with a new session make exactly one account row, with a balance of zero, even all at once', async () => {
    const u = h.auth.createUser('concurrent-92@example.com', 'password-92-x');
    expect(await h.creatorIdOf(u.id)).toBeNull();
    const cookie = await sessionCookie('concurrent-92@example.com', 'password-92-x');
    const answers = await Promise.all(Array.from({ length: 24 }, (_, i) => fetch(`${h.url}${i % 2 ? '/api/me' : '/api/projects'}`, { headers: { cookie } })));
    expect(answers.map((r) => r.status)).toEqual(Array(24).fill(200));
    const rows = await h.db.pool.query(`select id, user_id, has_active_plan from public.creators where user_id = $1`, [u.id]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].has_active_plan).toBe(false);
    expect(await balance(h.db.pool, rows.rows[0].id)).toBe(0);
    const me = await (await fetch(`${h.url}/api/me`, { headers: { cookie } })).json();
    expect(me.balanceText).toBe('0.00');
    // the creator's id in our tables is reached from the Supabase user's id, and only from it
    expect(rows.rows[0].user_id).toBe(u.id);
  });

  it('email first, then Google with the same verified email: the same account', async () => {
    const s = await h.signedIn('both-92@example.com', 'password-92-both');
    h.auth.googleEnabled = true;
    h.auth.googleAccount = { email: 'both-92@example.com' };
    const page = await (await h.context()).newPage();
    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Sign in with Google' }).click();
    await page.waitForURL(`${h.url}/`);
    expect(await h.creatorIdOf(h.auth.userByEmail('both-92@example.com')!.id)).toBe(s.creatorId);
    expect((await h.db.pool.query(`select count(*)::int as n from public.creators`)).rows[0].n).toBe(2);
  });

  it('Google first, then a password set by the reset link: email sign-in reaches the same account', async () => {
    h.auth.googleEnabled = true;
    h.auth.googleAccount = { email: 'google-first-92@example.com' };
    const page = await (await h.context()).newPage();
    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Sign in with Google' }).click();
    await page.waitForURL(`${h.url}/`);
    const userId = h.auth.userByEmail('google-first-92@example.com')!.id;
    const creatorId = await h.creatorIdOf(userId);
    expect(creatorId).toBeTruthy();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    // As Supabase documents, an OAuth account gets a password by updating the user: here through the reset link.
    await page.goto('/forgot-password');
    await page.getByLabel('Email', { exact: true }).fill('google-first-92@example.com');
    await page.getByRole('button', { name: 'Email me a link' }).click();
    await page.locator('p[role=status]').waitFor();
    await page.goto(h.auth.lastMail('google-first-92@example.com', 'recovery')!.link);
    await page.waitForURL(/\/reset-password$/);
    await page.getByLabel(/New password/).fill('password-92-google');
    await page.getByRole('button', { name: 'Save the new password' }).click();
    await page.waitForURL(`${h.url}/`);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    await page.getByLabel('Email', { exact: true }).fill('google-first-92@example.com');
    await page.getByLabel('Password', { exact: true }).fill('password-92-google');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);
    expect(await h.creatorIdOf(userId)).toBe(creatorId);
    expect((await h.db.pool.query(`select count(*)::int as n from public.creators where user_id = $1`, [userId])).rows[0].n).toBe(1);
  });
});
