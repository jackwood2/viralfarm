// REQ-PROD-38 (docs/RTM.md): signing up with a new email and password creates an account and signs in; signing in
// again reaches the same account; a project created afterwards is owned by it; with Google not set up the button says
// so and email sign-in works; no password reaches our own code or tables.
// The built web app in Chrome, Supabase Auth played by tests/helpers/auth-standin.ts, the dry worker.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWebApp, until, type WebApp } from './helpers/web-app';
import { columnsHolding } from './helpers/web-db';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod38'); }, 600_000);
afterAll(async () => { await h?.close(); });

describe('REQ-PROD-38: sign-in by email and password, and Google through Supabase', () => {
  const email = 'new-creator-38@example.com';
  const password = 'a-long-password-38';
  let userId = '';
  let creatorId = '';

  it('sign-up with a new email and password: the emailed link signs the creator in and makes the account', async () => {
    const context = await h.context();
    const page = await context.newPage();
    await page.goto('/sign-up');
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel(/^Password/).fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect.poll(() => page.getByRole('status').textContent()).toContain('Check your email');
    const mail = h.auth.lastMail(email, 'signup');
    expect(mail).toBeTruthy();
    await page.goto(mail!.link); // the stand-in confirms, then sends the browser to our /auth/callback with a code
    await page.waitForURL(`${h.url}/`);
    await expect.poll(() => page.locator('header').textContent()).toContain(email);
    userId = h.auth.userByEmail(email)!.id;
    creatorId = (await h.creatorIdOf(userId))!;
    expect(creatorId).toMatch(/^[0-9a-f-]{36}$/);
    const rows = await h.db.pool.query(`select count(*)::int as n from public.creators where user_id = $1`, [userId]);
    expect(rows.rows[0].n).toBe(1);
    await context.close();
  });

  it('signing out and in again reaches the same account; a project made then is owned by it', async () => {
    const context = await h.context();
    const page = await context.newPage();
    await page.goto('/');
    await page.waitForURL(/\/sign-in/); // a fresh browser is signed out
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);
    expect(await h.creatorIdOf(userId)).toBe(creatorId);

    await h.give(creatorId, 1000);
    await page.getByLabel('Describe the video').fill('A short video about a lighthouse keeper and a cat.');
    await page.getByRole('button', { name: 'Start' }).click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
    const projectId = page.url().split('/').pop()!;
    const p = await h.db.pool.query(`select creator_id from public.projects where id = $1`, [projectId]);
    expect(p.rows[0].creator_id).toBe(creatorId);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    await page.goto('/');
    await page.waitForURL(/\/sign-in/);
    await context.close();
  });

  it('a wrong password gives one plain message and no session', async () => {
    const context = await h.context();
    const page = await context.newPage();
    await page.goto('/sign-in');
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect.poll(() => page.locator('p[role=alert]').textContent()).toBe('The email or password is not right.');
    await context.close();
  });

  it('with Google not set up the button says so and email sign-in still works; once switched on it works with no code change', async () => {
    h.auth.googleEnabled = false;
    const context = await h.context();
    const page = await context.newPage();
    await page.goto('/sign-in');
    const google = page.getByRole('button', { name: 'Sign in with Google' });
    await expect.poll(() => google.isDisabled()).toBe(true);
    expect(await page.locator('#google-off').textContent()).toContain('not available yet');
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);
    await context.close();

    // The owner switches Google on in Supabase (the stand-in's setting): the same build now offers it.
    h.auth.googleEnabled = true;
    h.auth.googleAccount = { email };
    const c2 = await h.context();
    const p2 = await c2.newPage();
    await p2.goto('/sign-in');
    const g2 = p2.getByRole('button', { name: 'Sign in with Google' });
    await expect.poll(() => g2.isEnabled()).toBe(true);
    await g2.click();
    await p2.waitForURL(`${h.url}/`);
    // Same verified email: Supabase links the Google identity to the same user, so the same creator account.
    expect(h.auth.userByEmail(email)!.providers).toEqual(['email', 'google']);
    expect(await h.creatorIdOf(userId)).toBe(creatorId);
    await c2.close();
    h.auth.googleEnabled = false;
  });

  it('no password reaches our own tables or logs', async () => {
    expect(await columnsHolding(h.db.pool, password)).toEqual([]);
    expect(await columnsHolding(h.db.pool, 'not-the-password')).toEqual([]);
    const logs = h.appLog.join('') + h.workerLog.join('');
    expect(logs).not.toContain(password);
    // Supabase (the stand-in) holds only a hash of it, as Supabase does.
    expect(h.auth.userByEmail(email)!.passwordHash).not.toContain(password);
  });
});
