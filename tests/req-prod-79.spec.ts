// REQ-PROD-79 as amended (decision 121) adds, tested below: the log lines of a creator's projects without content, one
// project's detail with its content on asking, an alert marked dealt with without a refund (with a reason), blocking and
// unblocking an account (the web side; the back end's: tests/req-prod-79-block.spec.ts), and the free allowance's list
// (REQ-MON-15).
//
// REQ-PROD-79 (docs/RTM.md): a named team member sees a creator's entries in order, spending per project, the alerts
// with their cost, the plan state and the provider's cost beside each charge; a refund with a reason appears as its own
// entry and marks the alert as dealt with; a creator and a visitor get nothing from any admin route.
//
// The built web app in Chrome (tests/helpers/web-app.ts: local Postgres, the Auth stand-in with its admin API's reads,
// the worker in --dry mode). TEAM_MEMBERS names one person by email and one by Supabase user id; a second app runs with
// the setting unset (the default: nobody).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { balance, grantFreeAllowance, projectReport, refund, COST_KINDS } from '../lib/credits';
import { teamFixture, MARK } from './helpers/team-fixture';
import { STANDIN_SERVICE_KEY } from './helpers/auth-standin';
import { pageFetch, startProject, startWebApp, waitStatus, WEB, type WebApp } from './helpers/web-app';

const TEAM_EMAIL = 'team-lead@example.com';
const TEAM_ID = randomUUID();
let h: WebApp;
beforeAll(async () => {
  h = await startWebApp('prod79', { env: { TEAM_MEMBERS: `${TEAM_EMAIL}, ${TEAM_ID}`, SUPABASE_SERVICE_ROLE_KEY: STANDIN_SERVICE_KEY } });
}, 600_000);
afterAll(async () => { if (process.env.VF_DEBUG_79) console.log(h?.appLog.join('').slice(-6000)); await h?.close(); });

const exact = (micro: number | string) => {
  const n = BigInt(micro);
  const a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, '0')}`;
};
const alert = async (kind: string, detail: Record<string, unknown>) =>
  Number((await h.db.pool.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb) returning id`, [kind, JSON.stringify(detail)])).rows[0].id);
/** What an answer looks like with the per-request parts (script nonces, build ids, request ids) taken out. */
const normal = (html: string) =>
  html.replace(/nonce="[^"]*"/g, 'nonce=""').replace(/(\\*"nonce\\*"\s*:\s*\\*")[^"\\]*/g, '$1').replace(/"[A-Za-z0-9_-]{20,}"/g, '""');
/** Where two texts first differ, with some context (for a failure's message). */
const firstDiff = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i >= a.length && i >= b.length ? '' : `at ${i}:\n  ${a.slice(Math.max(0, i - 120), i + 200)}\n  ${b.slice(Math.max(0, i - 120), i + 200)}`;
};

let creator: Awaited<ReturnType<WebApp['signedIn']>>;
let team: Awaited<ReturnType<WebApp['signedIn']>>;
let live = '';
let gone = '';
let crashAlert = 0;
let voiceAlert = 0;
let payAlert = 0;

describe('REQ-PROD-79: the team\'s page', () => {
  it('setup: a creator with work, a refund, a deleted project, a plan, and alerts about them', async () => {
    creator = await h.signedIn();
    await h.give(creator.creatorId, 3000);
    live = await startProject(creator.page, h, { text: 'A film the team will look at.', wants: 'video' });
    await waitStatus(h, live, ['awaiting_input'], 90_000);
    gone = await startProject(creator.page, h, { text: 'A film then deleted.', wants: 'video' });
    await waitStatus(h, gone, ['awaiting_input'], 90_000);
    expect((await pageFetch(creator.page, `/api/projects/${gone}`, { method: 'DELETE' })).status).toBe(200);
    await refund(h.db.pool, { creatorId: creator.creatorId, projectId: live, microCredits: 1_500_000, givenBy: 'team (setup)', reason: 'an earlier refund', idempotencyKey: `t79-${randomUUID()}` });
    // a plan, as lib/payments records one
    await h.db.pool.query(`insert into public.payments_customers (creator_id, stripe_customer_id) values ($1, 'cus_t79abcdefgh')`, [creator.creatorId]);
    await h.db.pool.query(
      `insert into public.payments_subscriptions (stripe_subscription_id, creator_id, stripe_customer_id, status, current_period_end, fetched_at)
       values ('sub_t79abcdefgh', $1, 'cus_t79abcdefgh', 'active', now() + interval '20 days', now())`,
      [creator.creatorId],
    );
    // alerts as lib/projects, lib/voice and lib/payments write them
    crashAlert = await alert('project_turn_crashed', { projectId: live, turnId: randomUUID(), creatorId: creator.creatorId, providerCostUsdMicros: 9000, microCredits: 18_000_000, lostProviderCostUsdMicros: 4000, lostMicroCredits: 8_000_000 });
    voiceAlert = await alert('voice_unconfirmed', { projectId: live, creatorId: creator.creatorId, microCredits: 2_500_000, providerCostUsdMicros: 1250 });
    payAlert = await alert('payment_dispute_created', { creator: creator.creatorId, event: 'evt_t79' });
    await alert('web_server_error', { where: 'elsewhere' }); // about nobody
  });

  it('a named team member (by email) sees the open alerts across creators, newest first, and finds the creator by email', async () => {
    team = await h.signedIn(TEAM_EMAIL);
    await team.page.goto('/team');
    const rows = await team.page.locator('[data-testid="open-alerts"] tbody tr').evaluateAll((trs) => trs.map((tr) => Number(tr.getAttribute('data-alert'))));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows).toEqual([...rows].sort((a, b) => b - a));
    expect(rows).toEqual(expect.arrayContaining([crashAlert, voiceAlert, payAlert]));
    const crashRow = team.page.locator(`[data-testid="open-alerts"] tr[data-alert="${crashAlert}"]`);
    expect(await crashRow.textContent()).toContain(creator.creatorId);
    expect(await crashRow.textContent()).toContain('8.000000'); // the lost work's cost to the creator

    await team.page.getByRole('textbox', { name: /Find a creator/ }).fill(creator.email);
    await team.page.getByRole('button', { name: 'Find' }).click();
    await team.page.waitForURL(`${h.url}/team/creators/${creator.creatorId}`);

    // the balance, and every entry in order with the provider's cost beside each charge
    expect(await team.page.getByTestId('balance').textContent()).toContain(exact(await balance(h.db.pool, creator.creatorId)));
    const entries = (await h.db.pool.query(`select id, kind, micro_credits, provider_cost_usd_micros from credit_entries where creator_id = $1 order by id`, [creator.creatorId])).rows;
    const shown = await team.page.locator('[data-testid="entries"] tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '')));
    expect(shown.map((r) => Number(r[0]))).toEqual(entries.map((e) => Number(e.id)));
    for (const [i, e] of entries.entries()) {
      expect(shown[i][2]).toBe(e.kind);
      expect(shown[i][3]).toBe(exact(e.micro_credits));
      expect(shown[i][4]).toBe(e.provider_cost_usd_micros === null ? '' : `$${exact(e.provider_cost_usd_micros)}`);
    }
    const kinds = new Set(entries.map((e) => e.kind));
    for (const k of ['purchase', 'screening', 'model', 'refund']) expect(kinds, k).toContain(k);

    // each project, the deleted one marked, with what it spent by kind (credits and provider cost)
    for (const id of [live, gone]) {
      const row = await team.page.locator(`[data-testid="projects"] tr[data-project="${id}"]`).evaluate((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? ''));
      const r = await projectReport(h.db.pool, id, { creatorId: creator.creatorId });
      COST_KINDS.forEach((k, j) => expect(row[2 + j], `${id} ${k}`).toBe(`${exact(r.byKind[k].microCreditsDeducted)} / $${exact(r.byKind[k].providerCostUsdMicros)}`));
      if (id === gone) expect(row[1]).toMatch(/^Deleted .* by /);
      else expect(row[1]).toBe('awaiting_input');
    }
    // the alerts about this creator (by creatorId, by `creator`, by project), with their cost and whether dealt with
    const mine = await team.page.locator('[data-testid="alerts"] tbody tr').evaluateAll((trs) => trs.map((tr) => Number(tr.getAttribute('data-alert'))));
    expect(mine).toEqual(expect.arrayContaining([crashAlert, voiceAlert, payAlert]));
    expect(await team.page.getByTestId(`alert-${crashAlert}-dealt`).textContent()).toBe('Open');
    // the plan and payments
    expect(await team.page.getByTestId('plan').textContent()).toMatch(/Plan: active \(active\)/);
  });

  it('a refund with a reason, tied to an alert: its own entry with who and why; the alert is marked dealt with, by whom; the same form sent twice gives once', async () => {
    await team.page.goto(`/team/creators/${creator.creatorId}`);
    const before = await balance(h.db.pool, creator.creatorId);
    await team.page.getByRole('combobox', { name: /For the alert/ }).selectOption(String(crashAlert));
    expect(await team.page.getByRole('textbox', { name: 'Credits' }).inputValue()).toBe('8.000000'); // offered: the lost work's cost
    const form = team.page.getByRole('form', { name: 'Give credits back' });
    await form.getByRole('textbox', { name: 'Reason' }).fill('Our worker crashed during this turn.');
    const token = await team.page.evaluate(() => document.querySelector('form[aria-label="Give credits back"]')?.getAttribute('data-token'));
    await form.getByRole('button', { name: 'Give the credits back' }).click();
    await expect.poll(() => team.page.getByRole('status').textContent(), { timeout: 15_000 }).toBe('Given.');
    // the form is emptied, so a second click gives nothing
    expect(await team.page.getByRole('textbox', { name: 'Credits' }).inputValue()).toBe('');
    // the same form sent again (a resend with its token): one refund
    const again = await pageFetch(team.page, '/api/team/refund', { json: { creatorId: creator.creatorId, token, credits: '8', reason: 'Our worker crashed during this turn.', alertId: crashAlert } });
    expect(again.json).toMatchObject({ ok: true, duplicate: true });
    const refunds = (await h.db.pool.query(
      `select id, micro_credits, refund_by, refund_reason, project_id from credit_entries where creator_id = $1 and kind = 'refund' and refund_reason = 'Our worker crashed during this turn.'`,
      [creator.creatorId],
    )).rows;
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ micro_credits: '8000000', refund_by: `team: ${TEAM_EMAIL}`, project_id: null });
    expect(await balance(h.db.pool, creator.creatorId)).toBe(before + 8_000_000);
    const res = (await h.db.pool.query(`select resolved_by_user_id, resolved_by_email, refund_entry_id, note from alert_resolutions where alert_id = $1`, [crashAlert])).rows;
    expect(res).toEqual([{ resolved_by_user_id: team.userId, resolved_by_email: TEAM_EMAIL, refund_entry_id: refunds[0].id, note: 'Our worker crashed during this turn.' }]);
    await team.page.reload();
    expect(await team.page.getByTestId(`alert-${crashAlert}-dealt`).textContent()).toMatch(new RegExp(`^Dealt with by ${TEAM_EMAIL.replace('.', '\\.')} at .*, refund entry ${refunds[0].id}$`));
    // gone from the open list
    await team.page.goto('/team');
    expect(await team.page.locator(`[data-testid="open-alerts"] tr[data-alert="${crashAlert}"]`).count()).toBe(0);
    expect(await team.page.locator(`[data-testid="open-alerts"] tr[data-alert="${voiceAlert}"]`).count()).toBe(1);
    // an alert already dealt with refuses a second refund (nothing given); an alert about another creator is refused
    const second = await pageFetch(team.page, '/api/team/refund', { json: { creatorId: creator.creatorId, token: randomUUID(), credits: '1', reason: 'again', alertId: crashAlert } });
    expect(second.status).toBe(409);
    const elsewhere = await pageFetch(team.page, '/api/team/refund', { json: { creatorId: creator.creatorId, token: randomUUID(), credits: '1', reason: 'not theirs', alertId: crashAlert + 3 } });
    expect(elsewhere.status).toBe(400);
    expect((await h.db.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'refund'`, [creator.creatorId])).rows[0].n).toBe(2);
  });

  it('every action of the team is recorded: who, what, about whom, when', async () => {
    const rows = (await h.db.pool.query(`select actor_user_id, actor_email, action, creator_id, alert_id, detail, at from team_actions order by id`)).rows;
    const acts = rows.map((r) => r.action);
    for (const a of ['open_alerts', 'find_creator', 'view_creator', 'refund']) expect(acts, a).toContain(a);
    expect(rows.every((r) => r.actor_email === TEAM_EMAIL && r.at instanceof Date)).toBe(true);
    const refundRow = rows.find((r) => r.action === 'refund')!;
    expect(refundRow).toMatchObject({ creator_id: creator.creatorId, alert_id: String(crashAlert) });
    expect(refundRow.detail).toMatchObject({ microCredits: 8_000_000, reason: 'Our worker crashed during this turn.', alertResolved: true });
    expect(rows.find((r) => r.action === 'find_creator')!.detail).toMatchObject({ query: creator.email, found: true });
    // the records cannot be changed or removed, the owner included
    await expect(h.db.pool.query(`update team_actions set action = 'x'`)).rejects.toMatchObject({ code: '42501' });
    await expect(h.db.pool.query(`delete from alert_resolutions`)).rejects.toMatchObject({ code: '42501' });
  });

  it('a team member named by user id gets in too', async () => {
    const u = h.auth.createUser('by-id@example.com', 'pw-by-id-79');
    h.auth.users.delete(u.id);
    u.id = TEAM_ID;
    h.auth.users.set(TEAM_ID, u);
    const byId = await h.signedIn('by-id@example.com', 'pw-by-id-79');
    const r = await byId.page.goto('/team');
    expect(r?.status()).toBe(200);
    expect(await byId.page.getByRole('heading', { name: 'The team\'s page' }).count()).toBe(1);
  });

  it('the log lines of the creator\'s projects, without content; one project\'s detail WITH content only on asking; both recorded', async () => {
    const owner = new pg.Client({ connectionString: h.db.url });
    await owner.connect();
    let fx: Awaited<ReturnType<typeof teamFixture>>;
    try { fx = await teamFixture(owner, creator.creatorId); } finally { await owner.end(); }
    await team.page.goto(`/team/creators/${creator.creatorId}`);
    const kinds = await team.page.locator('[data-testid="logs"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-kind')));
    for (const k of ['turn', 'tool', 'command', 'model_call', 'alert']) expect(kinds, k).toContain(k);
    const logsText = (await team.page.getByTestId('logs').textContent()) ?? '';
    expect(logsText).toContain('write_file');
    expect(logsText).toContain('render tool: ffmpeg exited 1'); // the worker's error
    const page = await team.page.content();
    for (const m of Object.values(MARK)) expect(page, m).not.toContain(m);
    // One project's detail, asked for: its content.
    await team.page.locator(`a[href="/team/creators/${creator.creatorId}/projects/${fx.projectId}"]`).click();
    await team.page.waitForURL(new RegExp(`/projects/${fx.projectId}$`));
    const detail = await team.page.content();
    for (const m of Object.values(MARK)) expect(detail, m).toContain(m);
    const acts = (await h.db.pool.query(`select action, detail from team_actions where action = 'view_project_detail' and creator_id = $1`, [creator.creatorId])).rows;
    expect(acts.length).toBeGreaterThan(0);
    expect(acts[0].detail).toMatchObject({ projectId: fx.projectId });
    // Another creator's project under this creator's address: not found.
    const other = await h.signedIn();
    const { projectId: theirs } = (await h.db.pool.query(`insert into projects (creator_id, title) values ($1, 'theirs') returning id as "projectId"`, [other.creatorId])).rows[0];
    const r = await team.page.goto(`/team/creators/${creator.creatorId}/projects/${theirs}`);
    expect(r?.status()).toBe(404);
  });

  it('an alert marked as dealt with WITHOUT a refund, with a reason, by whom; nothing given', async () => {
    const refundsBefore = (await h.db.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'refund'`, [creator.creatorId])).rows[0].n;
    await team.page.goto(`/team/creators/${creator.creatorId}`);
    const form = team.page.getByTestId('resolve-alert-form');
    await form.getByRole('combobox', { name: 'Alert' }).selectOption(String(voiceAlert));
    await form.getByRole('textbox', { name: 'Reason' }).fill('ElevenLabs confirmed the request was never billed.');
    await form.getByRole('button', { name: 'Mark as dealt with' }).click();
    await expect.poll(() => form.getByRole('status').textContent(), { timeout: 15_000 }).toBe('Marked as dealt with.');
    const res = (await h.db.pool.query(`select resolved_by_user_id, resolved_by_email, refund_entry_id, note from alert_resolutions where alert_id = $1`, [voiceAlert])).rows;
    expect(res).toEqual([{ resolved_by_user_id: team.userId, resolved_by_email: TEAM_EMAIL, refund_entry_id: null, note: 'ElevenLabs confirmed the request was never billed.' }]);
    expect((await h.db.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind = 'refund'`, [creator.creatorId])).rows[0].n).toBe(refundsBefore);
    await team.page.reload();
    expect(await team.page.getByTestId(`alert-${voiceAlert}-dealt`).textContent()).toMatch(/no refund: ElevenLabs confirmed/);
    // Twice, or with no reason, or another creator's alert: refused.
    expect((await pageFetch(team.page, '/api/team/alert', { json: { creatorId: creator.creatorId, alertId: voiceAlert, reason: 'again' } })).status).toBe(409);
    expect((await pageFetch(team.page, '/api/team/alert', { json: { creatorId: creator.creatorId, alertId: payAlert, reason: '' } })).status).toBe(400);
    const recorded = (await h.db.pool.query(`select detail from team_actions where action = 'resolve_alert' and alert_id = $1`, [voiceAlert])).rows;
    expect(recorded).toHaveLength(1);
    expect(recorded[0].detail).toMatchObject({ refund: false });
  });

  it('blocking an account with a reason: the creator signs in and reads, cannot start, continue or buy; unblocking restores; both recorded', async () => {
    const balanceBefore = await balance(h.db.pool, creator.creatorId);
    await team.page.goto(`/team/creators/${creator.creatorId}`);
    const form = team.page.getByTestId('block-form');
    await form.getByRole('textbox', { name: 'Reason' }).fill('Chargeback opened on the last payment.');
    await form.getByRole('button', { name: /^Block/ }).click();
    await expect.poll(() => form.getByRole('status').textContent(), { timeout: 15_000 }).toMatch(/^Blocked\./);
    await team.page.reload();
    expect(await team.page.getByTestId('block-state').textContent()).toMatch(/^BLOCKED \(last: block by team-lead@example\.com at .*: Chargeback opened/);
    // The creator: reads, sees the note; every route that starts, continues, re-makes or buys refuses.
    await creator.page.goto('/');
    expect(await creator.page.getByTestId('account-blocked').count()).toBe(1);
    expect((await pageFetch(creator.page, '/api/projects')).status).toBe(200);
    expect((await pageFetch(creator.page, '/api/credits')).status).toBe(200);
    for (const [url, json] of [
      [`/api/projects/${live}/send`, { kind: 'answer', text: 'go on', wants: 'video' }],
      [`/api/projects/${live}/send`, { kind: 'remake', version: 1 }],
      ['/api/payments/checkout', { kind: 'pack', pack: 'small' }],
      ['/api/payments/change', { plan: 'plan' }],
    ] as const) {
      const r = await pageFetch(creator.page, url, { json });
      expect({ url, status: r.status, blocked: r.json?.accountBlocked }).toEqual({ url, status: 403, blocked: true });
    }
    const made = await creator.page.evaluate(async () => {
      const f = new FormData(); f.set('description', 'a new film'); f.set('wants', 'video');
      const r = await fetch('/api/projects', { method: 'POST', body: f }); return { status: r.status, body: await r.json() };
    });
    expect(made).toMatchObject({ status: 403, body: { accountBlocked: true } });
    expect(await balance(h.db.pool, creator.creatorId)).toBe(balanceBefore);
    // Unblocking restores.
    await team.page.getByTestId('block-form').getByRole('textbox', { name: 'Reason' }).fill('Chargeback withdrawn.');
    await team.page.getByTestId('block-form').getByRole('button', { name: 'Unblock' }).click();
    await expect.poll(() => team.page.getByTestId('block-form').getByRole('status').textContent(), { timeout: 15_000 }).toBe('Unblocked.');
    const again = await startProject(creator.page, h, { text: 'After the unblock.', wants: 'plan' });
    expect(again).toMatch(/^[0-9a-f-]{36}$/);
    await waitStatus(h, again, ['awaiting_input'], 90_000); // the dry worker's charges land before the next test counts entries
    const acts = (await h.db.pool.query(`select action, detail from team_actions where creator_id = $1 and action in ('block', 'unblock') order by id`, [creator.creatorId])).rows;
    expect(acts.map((a) => [a.action, a.detail.reason])).toEqual([['block', 'Chargeback opened on the last payment.'], ['unblock', 'Chargeback withdrawn.']]);
  });

  it('REQ-MON-15: the team sees how many accounts received the free allowance, and which', async () => {
    const g = await grantFreeAllowance(h.db.pool, { creatorId: creator.creatorId }, { env: { FREE_ALLOWANCE_ACCOUNTS: '5', FREE_TIER_CREDITS: '100' } });
    expect(g.given).toBe(true);
    await team.page.goto('/team');
    const text = (await team.page.getByTestId('free-allowance').textContent()) ?? '';
    expect(text).toContain('Given to 1 account');
    expect(text).toContain(creator.creatorId);
  });

  it('a creator and a visitor get nothing from any admin route: exactly what an address that does not exist gives; nothing is written', async () => {
    const entriesBefore = (await h.db.pool.query(`select count(*)::int as n from credit_entries`)).rows[0].n;
    const actionsBefore = (await h.db.pool.query(`select count(*)::int as n from team_actions`)).rows[0].n;
    const visitor = await (await h.context()).newPage();
    await visitor.goto('/sign-in');
    const problems: unknown[] = [];
    const same = (what: object, a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) problems.push({ ...what, a, b }); };
    for (const [who, page] of [['creator', creator.page], ['visitor', visitor]] as const) {
      const body = { creatorId: creator.creatorId, token: randomUUID(), credits: '1000', reason: 'a creator giving themselves credits' };
      await page.goto(who === 'visitor' ? '/sign-in' : '/');
      for (const [admin, unknown] of [['/api/team/refund', '/api/no-such-route-79'], ['/api/team', '/api/no-such-route-79'], ['/api/team/block', '/api/no-such-route-79'], ['/api/team/alert', '/api/no-such-route-79']]) {
        for (const init of [{ json: body }, {}, { method: 'DELETE' }, { method: 'PUT', json: body }]) {
          const a = await pageFetch(page, admin, init);
          const u = await pageFetch(page, unknown, init);
          same({ who, admin, init: Object.keys(init) }, a.status, u.status);
          same({ who, admin, init: Object.keys(init), diff: 'body' }, firstDiff(normal(a.text).split(admin).join(''), normal(u.text).split(unknown).join('')), '');
        }
      }
      for (const [admin, unknown] of [['/team', '/nosuchpage79'], [`/team/creators/${creator.creatorId}`, `/nosuchpage79/nowhereatall/${creator.creatorId}`],
        [`/team/creators/${creator.creatorId}/projects/${live}`, `/nosuchpage79/nowhereatall/${creator.creatorId}/elsewhere/${live}`]]) {
        // the server's own answer (the page's DOM changes as its scripts run, at their own pace)
        const a = await page.goto(admin);
        const aBody = normal((await a?.text()) ?? '');
        const aUrl = new URL(page.url()).pathname;
        const u = await page.goto(unknown);
        const uBody = normal((await u?.text()) ?? '');
        const uUrl = new URL(page.url()).pathname;
        same({ who, admin }, a?.status(), u?.status());
        same({ who, admin, landed: true }, aUrl === admin ? 'same' : aUrl, uUrl === unknown ? 'same' : uUrl);
        const segs = (p: string) => p.split('/').filter(Boolean).map((x) => JSON.stringify(x).slice(1, -1));
        // (Next streams the root's <title> before or after the not-found page's titles as its rendering happens to
        // finish, for any address alike: the titles are compared as a set.)
        const titles = (x: string) => (x.match(/<title>[^<]*<\/title>/g) ?? []).sort().join('');
        same({ who, admin, titles: true }, [...new Set(titles(aBody).split('</title>'))].sort(), [...new Set(titles(uBody).split('</title>'))].sort());
        const noTitles = (x: string) => x.replace(/<title>[^<]*<\/title>/g, '');
        let ab = noTitles(aBody); for (const x of [admin, ...segs(admin)]) ab = ab.split(x).join('');
        let ub = noTitles(uBody); for (const x of [unknown, ...segs(unknown)]) ub = ub.split(x).join('');
        same({ who, admin, diff: 'page' }, firstDiff(ab, ub), '');
        if (/vfteam/.test(aBody)) problems.push({ who, admin, leak: 'internal path' });
      }
    }
    expect(problems).toEqual([]);
    expect((await h.db.pool.query(`select count(*)::int as n from credit_entries`)).rows[0].n).toBe(entriesBefore);
    expect((await h.db.pool.query(`select count(*)::int as n from team_actions`)).rows[0].n).toBe(actionsBefore);
  });

  it('the team\'s code path is apart from the creator\'s: only the team\'s pages and route import it', () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.next')) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
      }
    };
    walk(WEB);
    const teamDirs = [path.join(WEB, 'app', 'vfteam'), path.join(WEB, 'app', 'api', 'team'), path.join(WEB, 'server', 'team'), path.join(WEB, 'components', 'team')];
    const importers = files.filter((f) => /server\/team\/|components\/team\//.test(fs.readFileSync(f, 'utf8').match(/from\s+['"][^'"]+['"]/g)?.join('\n') ?? ''));
    expect(importers.length).toBeGreaterThan(0);
    // the proxy takes only the list's check (members.ts), to serve the pages to the team; the API's catch-all only the
    // not-found answer it shares with the team's routes
    const outside = importers.filter((f) => !teamDirs.some((d) => f.startsWith(d + path.sep))).sort();
    expect(outside).toEqual([path.join(WEB, 'app', 'api', '[...rest]', 'route.ts'), path.join(WEB, 'proxy.ts')].sort());
    expect(fs.readFileSync(path.join(WEB, 'proxy.ts'), 'utf8').match(/from\s+['"][^'"]*team[^'"]*['"]/g)).toEqual([`from './server/team/members'`]);
    expect(fs.readFileSync(path.join(WEB, 'app', 'api', '[...rest]', 'route.ts'), 'utf8').match(/import[^;]*team[^;]*;/g)).toEqual([`import { apiNotFound } from '@/server/team/access';`]);
  });
});

describe('REQ-PROD-79: with TEAM_MEMBERS unset (the default), nobody gets in', () => {
  let none: WebApp;
  beforeAll(async () => { none = await startWebApp('prod79none', { worker: 'none' }); }, 600_000);
  afterAll(async () => { await none?.close(); });

  it('even the person who would be named sees not found', async () => {
    const would = await none.signedIn(TEAM_EMAIL);
    expect((await would.page.goto('/team'))?.status()).toBe(404);
    const r = await pageFetch(would.page, '/api/team/refund', { json: { creatorId: would.creatorId, token: randomUUID(), credits: '1', reason: 'none' } });
    expect(r.status).toBe(404);
  });
});
