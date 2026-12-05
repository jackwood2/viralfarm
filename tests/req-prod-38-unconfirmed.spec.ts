// REQ-PROD-38 as amended (decision 115): "A creator whose email is not yet confirmed can sign in but cannot start or
// continue any work: the back end refuses it with a plain note and a way to send the confirmation again." With
// REQ-MON-15: the free allowance is given when an account is first seen confirmed, never before.
//
// Local part: the built web app in Chrome with the Auth stand-in told to let an UNCONFIRMED email sign in
// (allowUnconfirmedSignIn: as a project whose sign-in setting lets one through), so the back end's own check is what is
// tested: every route that starts, continues, re-makes or buys refuses; reading stays allowed; the page shows the note
// and sends the link again; once Auth says the email is confirmed, the work goes through and the allowance arrives.
//
// Remote part (SUPABASE_REMOTE_TESTS=1): against the real project, an unconfirmed throwaway user under example.com made
// through the Auth admin API: Supabase itself refuses its sign-in (email_not_confirmed), the user record's
// email_confirmed_at (the field the back end reads) is null; confirmed through the admin API, it signs in, Auth's
// /user answers the confirmation, and the back end's recording (lib/credits noteEmailConfirmed) on the real database
// records it once and gives the allowance once. Everything made is removed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { balance, noteEmailConfirmed } from '../lib/credits';
import { createProject } from '../lib/projects';
import type { Page } from 'playwright-core';
import { pageFetch, startWebApp, type WebApp } from './helpers/web-app';
import { remoteSsl } from './helpers/remote-db';

let h: WebApp;
beforeAll(async () => {
  h = await startWebApp('p38u', { env: { FREE_ALLOWANCE_ACCOUNTS: '2', FREE_TIER_CREDITS: '300' } });
  h.auth.allowUnconfirmedSignIn = true;
}, 600_000);
afterAll(async () => { await h?.close(); });

const newProjectThroughPage = (page: Page) => page.evaluate(async () => {
  const f = new FormData(); f.set('description', 'A film about a lighthouse.'); f.set('wants', 'plan');
  const r = await fetch('/api/projects', { method: 'POST', body: f }); return { status: r.status, body: await r.json() };
});

describe('REQ-PROD-38: an unconfirmed creator can sign in and read, and cannot start, continue, re-make or buy', () => {
  it('refused with the plain note on every such route; reading allowed; the link can be sent again; once confirmed, the work goes through and the free allowance arrives', async () => {
    const email = `unconfirmed-${randomBytes(4).toString('hex')}@example.com`;
    const password = `pw-${randomBytes(6).toString('hex')}`;
    h.auth.createUser(email, password, { confirmed: false });
    const s = await h.signedIn(email, password);
    // The page says so, with the way to send the link again.
    expect(await s.page.getByTestId('account-unconfirmed').count()).toBe(1);
    const mailsBefore = h.auth.outbox.filter((m) => m.to === email).length;
    await s.page.getByRole('button', { name: 'Send the link again' }).click();
    await expect.poll(() => h.auth.outbox.filter((m) => m.to === email).length, { timeout: 10_000 }).toBe(mailsBefore + 1);
    // Reading: allowed.
    for (const url of ['/api/projects', '/api/credits', '/api/me']) expect((await pageFetch(s.page, url)).status, url).toBe(200);
    expect((await pageFetch(s.page, '/api/me')).json.account).toEqual({ confirmed: false, blocked: false });
    // Every route that starts, continues, re-makes or buys: 403, the plain note, the way to resend; nothing written.
    const { projectId } = await createProject(h.db.pool, { creatorId: s.creatorId, title: 'made by the test' });
    const made = await newProjectThroughPage(s.page);
    expect(made).toMatchObject({ status: 403, body: { needsConfirmation: true, resend: '/auth/resend', error: expect.stringMatching(/^Please confirm your email address/) } });
    for (const [url, json] of [
      [`/api/projects/${projectId}/send`, { kind: 'idea', text: 'go', wants: 'video' }],
      [`/api/projects/${projectId}/send`, { kind: 'resume' }],
      [`/api/projects/${projectId}/send`, { kind: 'remake', version: 1 }],
      ['/api/payments/checkout', { kind: 'plan' }],
      ['/api/payments/change', { plan: 'plan' }],
    ] as const) {
      const r = await pageFetch(s.page, url, { json });
      expect({ url, kind: (json as { kind?: string }).kind, status: r.status, note: r.json?.needsConfirmation }).toEqual({ url, kind: (json as { kind?: string }).kind, status: 403, note: true });
    }
    const pic = await s.page.evaluate(async (u) => (await fetch(u, { method: 'POST', body: new Uint8Array([1, 2, 3]) })).status, `/api/projects/${projectId}/references`);
    expect(pic).toBe(403);
    expect((await h.db.pool.query(`select count(*)::int as n from projects where creator_id = $1`, [s.creatorId])).rows[0].n).toBe(1);
    expect((await h.db.pool.query(`select count(*)::int as n from project_inputs where creator_id = $1`, [s.creatorId])).rows[0].n).toBe(0);
    expect((await h.db.pool.query(`select count(*)::int as n from payments_checkouts where creator_id = $1`, [s.creatorId])).rows[0].n).toBe(0);
    // REQ-MON-15: an unconfirmed account receives nothing.
    expect(await balance(h.db.pool, s.creatorId)).toBe(0);
    expect((await h.db.pool.query(`select email_confirmed_at from creators where id = $1`, [s.creatorId])).rows[0].email_confirmed_at).toBeNull();

    // The link followed (Auth now says confirmed): the next request goes through, the confirmation is recorded and the
    // allowance given (300 credits: enough to start).
    h.auth.confirm(email);
    const ok = await newProjectThroughPage(s.page);
    expect(ok.status).toBe(201);
    expect((await h.db.pool.query(`select email_confirmed_at from creators where id = $1`, [s.creatorId])).rows[0].email_confirmed_at).toBeInstanceOf(Date);
    expect((await h.db.pool.query(`select kind, micro_credits::text as m from credit_entries where creator_id = $1 and kind = 'free_allowance'`, [s.creatorId])).rows).toEqual([{ kind: 'free_allowance', m: '300000000' }]);
    await s.page.reload();
    expect(await s.page.getByTestId('account-unconfirmed').count()).toBe(0);
  }, 180_000);

  it('a creator confirmed from the start (the usual case) works as before and receives the allowance while under the count', async () => {
    const s = await h.signedIn();
    expect(await s.page.getByTestId('account-unconfirmed').count()).toBe(0);
    expect((await pageFetch(s.page, '/api/me')).json.account).toEqual({ confirmed: true, blocked: false });
    expect(await balance(h.db.pool, s.creatorId)).toBe(300_000_000);
    // The count (2) is now reached: a third account receives nothing.
    const third = await h.signedIn();
    expect((await pageFetch(third.page, '/api/me')).json.account.confirmed).toBe(true);
    expect(await balance(h.db.pool, third.creatorId)).toBe(0);
    expect((await h.db.pool.query(`select count(*)::int as n from free_allowance_grants`)).rows[0].n).toBe(2);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// The real project
// ---------------------------------------------------------------------------------------------------------------------
const REMOTE = process.env.SUPABASE_REMOTE_TESTS === '1';
describe.skipIf(!REMOTE)('REQ-PROD-38 against the real Supabase project: an unconfirmed throwaway user', () => {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, '') ?? '';
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  const publishable = process.env.SUPABASE_ANON_KEY ?? '';
  const email = `vf-remote-test-unconfirmed-${randomBytes(4).toString('hex')}@example.com`;
  const password = `Pw-${randomBytes(12).toString('hex')}`;
  let userId = '';
  let owner: pg.Pool;
  const admin = (path: string, init: RequestInit = {}) =>
    fetch(`${url}/auth/v1${path}`, { ...init, headers: { apikey: secret, authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: process.env.SUPABASE_DB_URL, ssl: remoteSsl(process.env.SUPABASE_DB_URL ?? ''), max: 2 });
  });
  afterAll(async () => {
    if (userId) {
      const c = await owner.connect();
      try {
        // The rows this test made, as tests/supabase-remote.spec.ts removes its own: the append-only guards (user
        // triggers) off for the four tables in one owner transaction, back on before it commits.
        await c.query('begin');
        const T = ['free_allowance_grants', 'credit_entries', 'credit_accounts', 'creators'];
        for (const t of T) await c.query(`alter table public.${t} disable trigger user`);
        const cr = (await c.query(`select id from public.creators where user_id = $1`, [userId])).rows.map((r) => r.id);
        if (cr.length) {
          await c.query(`delete from public.free_allowance_grants where creator_id = any($1)`, [cr]);
          await c.query(`delete from public.credit_entries where creator_id = any($1)`, [cr]);
          await c.query(`delete from public.credit_accounts where creator_id = any($1)`, [cr]);
          await c.query(`delete from public.creators where id = any($1)`, [cr]);
        }
        for (const t of T) await c.query(`alter table public.${t} enable trigger user`);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
      await admin(`/admin/users/${userId}`, { method: 'DELETE' });
    }
    await owner?.end();
  });

  it('Supabase refuses its sign-in; its record says unconfirmed; confirmed, the back end records it once and gives the allowance once', async () => {
    const made = await admin('/admin/users', { method: 'POST', body: JSON.stringify({ email, password, email_confirm: false }) });
    expect(made.status).toBe(200);
    userId = (await made.json()).id;
    const signIn = () => fetch(`${url}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: publishable, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const refused = await signIn();
    expect(refused.status).toBe(400);
    expect((await refused.json()).error_code ?? '').toBe('email_not_confirmed');
    const rec = await (await admin(`/admin/users/${userId}`)).json();
    expect(rec.email_confirmed_at ?? null).toBeNull();

    // The creator row as the web app makes it on first sign-in; unconfirmed: nothing recorded, nothing given.
    const creatorId = (await owner.query(`insert into public.creators (user_id) values ($1) returning id`, [userId])).rows[0].id as string;
    expect((await owner.query(`select email_confirmed_at from public.creators where id = $1`, [creatorId])).rows[0].email_confirmed_at).toBeNull();

    // Confirmed (as the emailed link would): Supabase lets it sign in; Auth's own /user answers email_confirmed_at.
    expect((await admin(`/admin/users/${userId}`, { method: 'PUT', body: JSON.stringify({ email_confirm: true }) })).status).toBe(200);
    const ok = await signIn();
    expect(ok.status).toBe(200);
    const token = (await ok.json()).access_token as string;
    const me = await (await fetch(`${url}/auth/v1/user`, { headers: { apikey: publishable, authorization: `Bearer ${token}` } })).json();
    expect(typeof me.email_confirmed_at).toBe('string');

    // The back end's recording on the real database (as service_role, as the web app's pool runs): once, and the
    // allowance once (a test count of 100000: the project holds no real customers).
    const env = { FREE_ALLOWANCE_ACCOUNTS: '100000', FREE_TIER_CREDITS: '7', BOUGHT_CREDITS_MONTHS: '12' };
    const c = await owner.connect();
    try {
      await c.query('begin');
      await c.query('set local role service_role');
      const first = await noteEmailConfirmed(c, { creatorId, confirmedAt: new Date(me.email_confirmed_at) }, { env });
      const again = await noteEmailConfirmed(c, { creatorId, confirmedAt: new Date() }, { env });
      await c.query('commit');
      expect(first).toMatchObject({ first: true, allowance: { given: true, duplicate: false } });
      expect(again).toMatchObject({ first: false, allowance: { given: true, duplicate: true } });
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    const entries = (await owner.query(`select kind, micro_credits::text as m from public.credit_entries where creator_id = $1`, [creatorId])).rows;
    expect(entries).toEqual([{ kind: 'free_allowance', m: '7000000' }]);
    void randomUUID;
  }, 120_000);
});
