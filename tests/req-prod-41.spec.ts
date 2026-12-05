// REQ-PROD-41 (docs/RTM.md): a reset link works once; an expired one and a reused one are each rejected with a clear
// message and a resend option; sign-in, sign-up and reset answer the same for a known and an unknown email. Also: a
// wrong password gives one plain message; repeated attempts are slowed by the sign-in service (its 429 is shown plainly).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { startWebApp, type WebApp } from './helpers/web-app';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod41', { worker: 'none' }); }, 600_000);
afterAll(async () => { await h?.close(); });

const KNOWN = 'known-41@example.com';
const UNKNOWN = 'unknown-41@example.com';

async function forgot(page: Page, email: string): Promise<string> {
  await page.goto('/forgot-password');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByRole('button', { name: 'Email me a link' }).click();
  await page.locator('p[role=status]').waitFor();
  return (await page.locator('p[role=status]').textContent()) ?? '';
}

async function linkErrorShown(page: Page): Promise<void> {
  await page.waitForURL(/\/auth\/error/);
  await expect.poll(() => page.locator('p[role=alert]').first().textContent()).toContain('expired or was already used');
  // and a way to ask for a new one, right there
  expect(await page.getByRole('button', { name: 'Email me a link' }).count()).toBe(1);
}

describe('REQ-PROD-41: reset links, expired links, and answers that reveal nothing', () => {
  it('a reset link works once; used again it is refused with a clear message and a way to get a new one', async () => {
    h.auth.createUser(KNOWN, 'the-first-password');
    const page = await (await h.context()).newPage();
    await forgot(page, KNOWN);
    const link = h.auth.lastMail(KNOWN, 'recovery')!.link;
    await page.goto(link);
    await page.waitForURL(/\/reset-password$/);
    await page.getByLabel(/New password/).fill('the-second-password');
    await page.getByRole('button', { name: 'Save the new password' }).click();
    await page.waitForURL(`${h.url}/`);
    // the new password signs in; the old one does not
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    await page.getByLabel('Email', { exact: true }).fill(KNOWN);
    await page.getByLabel('Password', { exact: true }).fill('the-first-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect.poll(() => page.locator('p[role=alert]').textContent()).toBe('The email or password is not right.');
    await page.getByLabel('Password', { exact: true }).fill('the-second-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${h.url}/`);

    // the same link a second time, in a new browser
    const other = await (await h.context()).newPage();
    await other.goto(link);
    await linkErrorShown(other);
    // the offered form sends a new link
    await other.getByLabel('Email', { exact: true }).last().fill(KNOWN);
    const before = h.auth.outbox.length;
    await other.getByRole('button', { name: 'Email me a link' }).click();
    await expect.poll(() => h.auth.outbox.length).toBe(before + 1);
  });

  it('an expired reset link and an expired confirmation link are refused with a clear message and a way to get a new one', async () => {
    const page = await (await h.context()).newPage();
    await forgot(page, KNOWN);
    const link = h.auth.lastMail(KNOWN, 'recovery')!.link;
    h.auth.expireLinks();
    await page.goto(link);
    await linkErrorShown(page);

    // a sign-up whose confirmation link has expired
    const p2 = await (await h.context()).newPage();
    await p2.goto('/sign-up');
    await p2.getByLabel('Email', { exact: true }).fill('late-41@example.com');
    await p2.getByLabel(/^Password/).fill('a-password-41');
    await p2.getByRole('button', { name: 'Create account' }).click();
    await p2.locator('p[role=status]').waitFor();
    const confirm = h.auth.lastMail('late-41@example.com', 'signup')!.link;
    h.auth.expireLinks();
    await p2.goto(confirm);
    await p2.waitForURL(/\/auth\/error/);
    await expect.poll(() => p2.locator('p[role=alert]').first().textContent()).toContain('expired or was already used');
    await p2.getByRole('form', { name: 'Ask for a new confirmation link' }).getByLabel('Email', { exact: true }).fill('late-41@example.com');
    await p2.getByRole('button', { name: 'Send a new confirmation link' }).click();
    await expect.poll(() => h.auth.outbox.filter((m) => m.to === 'late-41@example.com' && m.kind === 'signup').length).toBe(2);
    // the new link works
    await p2.goto(h.auth.lastMail('late-41@example.com', 'signup')!.link);
    await p2.waitForURL(`${h.url}/`);
  });

  it('the reset page without a valid link says so and offers a new one', async () => {
    const page = await (await h.context()).newPage();
    await page.goto('/reset-password');
    expect(await page.locator('p[role=alert]').textContent()).toContain('expired or was already used');
    expect(await page.getByRole('button', { name: 'Email me a link' }).count()).toBe(1);
  });

  it('sign-in, sign-up and reset answer the same for a known and an unknown email', async () => {
    const page = await (await h.context()).newPage();
    // reset
    expect(await forgot(page, KNOWN)).toBe(await forgot(page, UNKNOWN));
    // sign-in: a wrong password for a known email reads as an unknown email
    const signIn = async (email: string) => {
      await page.goto('/sign-in');
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel('Password', { exact: true }).fill('wrong-password-41');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.locator('p[role=alert]').waitFor();
      return page.locator('p[role=alert]').textContent();
    };
    expect(await signIn(KNOWN)).toBe(await signIn(UNKNOWN));
    // sign-up: an email that has an account reads as a new one, and no email is sent to it
    const signUp = async (email: string) => {
      await page.goto('/sign-up');
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel(/^Password/).fill('some-password-41');
      await page.getByRole('button', { name: 'Create account' }).click();
      await page.locator('p[role=status]').waitFor();
      return page.locator('p[role=status]').textContent();
    };
    const mailsToKnown = h.auth.outbox.filter((m) => m.to === KNOWN).length;
    expect(await signUp(KNOWN)).toBe(await signUp('brand-new-41@example.com'));
    expect(h.auth.outbox.filter((m) => m.to === KNOWN).length).toBe(mailsToKnown);
  });

  it('repeated wrong passwords are slowed by the sign-in service and the page says so plainly', async () => {
    const page = await (await h.context()).newPage();
    await page.goto('/sign-in');
    let last = '';
    const statuses: number[] = [];
    for (let i = 0; i < h.auth.rateLimitAfter + 1; i++) {
      await page.getByLabel('Email', { exact: true }).fill('slow-41@example.com');
      await page.getByLabel('Password', { exact: true }).fill(`wrong-${i}-password`);
      const answered = page.waitForResponse((r) => r.url().endsWith('/auth/sign-in'));
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      statuses.push((await answered).status());
      await expect.poll(async () => (await page.getByRole('button', { name: 'Sign in', exact: true }).isEnabled())).toBe(true);
      last = (await page.locator('p[role=alert]').textContent()) ?? '';
    }
    expect(statuses).toEqual([...Array(h.auth.rateLimitAfter).fill(400), 429]);
    expect(last).toBe('Too many attempts. Please wait a little and try again.');
  });
});
