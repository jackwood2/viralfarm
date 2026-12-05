// REQ-MON-08: "active paid plan" means the creator's subscription is active as confirmed by Stripe server-to-server
// (webhook), never by the browser returning from Checkout.
// RTM: returning to the success URL without a verified webhook leaves the plan inactive; a verified subscription-active
// webhook activates it.
//
// What this file proves (lib/payments' receiver against the Stripe stand-in and the local Postgres): nothing but a
// verified notice activates a plan or grants credits; the signature is checked on the raw body with HMAC-SHA256 and
// a timestamp tolerance, as Stripe documents for a manual check; a forged, altered, stale, unsigned, Connect or
// live-mode notice does nothing; the notice's own fields (metadata, amounts) are never trusted; the same notice twice,
// at once or in turn, does its work once; notices in any order end in the same state; a crash between recording and
// granting leaves neither, and the next delivery does both.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { paymentsHarness, subscribe, balanceOf, activePlanFlag, alertsOf, WHSEC, at, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';
import { allAtOnce } from './helpers/ledger-db';
import { signStripePayload, verifyStripeSignature, handleStripeEvent, SignatureError } from '../lib/payments';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('mon08')));
afterAll(async () => h?.close());

const events = async (creatorId?: string) =>
  (await h.t.pool.query(`select event_id, outcome from payments_events ${creatorId ? 'where creator_id = $1' : ''}`, creatorId ? [creatorId] : [])).rows;

describe('REQ-MON-08 only a verified notice from Stripe activates a plan', () => {
  it('the creator returning to the success address, with no notice, leaves the plan inactive and grants nothing', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    // The browser lands on CHECKOUT_SUCCESS_URL with the session id: lib/payments has no code path that reads it.
    expect(s.page.url).toContain(s.page.sessionId);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    expect(await balanceOf(h, creatorId)).toBe(0);
    // A verified notice activates it.
    expect((await h.deliver('customer.subscription.created', s.sub.id)).body.outcome).toBe('recorded');
    expect(await activePlanFlag(h, creatorId)).toBe(true);
  });

  it('refuses, with 400 and nothing written, a notice signed with another secret, altered, unsigned, malformed or stale', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const before = (await events()).length;
    const body = JSON.stringify({ id: 'evt_forged1', object: 'event', type: 'invoice.paid', livemode: false, data: { object: { id: s.inv.id } } });
    const tries: [string, string | Buffer, Record<string, string>][] = [
      ['other secret', body, { 'stripe-signature': signStripePayload(body, 'whsec_someoneElse') }],
      ['altered body', body.replace('evt_forged1', 'evt_forged2'), { 'stripe-signature': signStripePayload(body, WHSEC) }],
      ['body re-serialized (spaces)', JSON.stringify(JSON.parse(body), null, 2), { 'stripe-signature': signStripePayload(body, WHSEC) }],
      ['no header', body, {}],
      ['v0 only', body, { 'stripe-signature': signStripePayload(body, WHSEC).replace('v1=', 'v0=') }],
      ['no timestamp', body, { 'stripe-signature': signStripePayload(body, WHSEC).replace(/^t=\d+,/, '') }],
      ['ten minutes old', body, { 'stripe-signature': signStripePayload(body, WHSEC, Math.floor(Date.now() / 1000) - 600) }],
      ['ten minutes ahead', body, { 'stripe-signature': signStripePayload(body, WHSEC, Math.floor(Date.now() / 1000) + 600) }],
      ['timestamp swapped', body, { 'stripe-signature': signStripePayload(body, WHSEC).replace(/^t=\d+/, `t=${Math.floor(Date.now() / 1000) - 1}`) }],
      ['short signature', body, { 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=abcd` }],
    ];
    for (const [why, b, headers] of tries) {
      const r = await h.post(b, { 'content-type': 'application/json', ...headers });
      expect(r.status, why).toBe(400);
    }
    // Signed correctly but not an event, or not JSON.
    for (const b of ['{"hello":1}', 'not json', JSON.stringify({ id: 'nope', object: 'event', type: 'x', livemode: false, data: { object: { id: 'x' } } })]) {
      const r = await h.post(b, { 'stripe-signature': signStripePayload(b, WHSEC) });
      expect(r.status).toBe(400);
    }
    expect((await h.post('', {}, 'GET')).status).toBe(405);
    expect((await events()).length).toBe(before);
    expect(await balanceOf(h, creatorId)).toBe(0);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
  });

  it('accepts a header with several v1 signatures (a rolled secret), unknown entries and debug metadata, in any order', async () => {
    const body = Buffer.from('{"x":1}');
    const t = Math.floor(Date.now() / 1000);
    const good = signStripePayload(body, WHSEC, t).split(',')[1];
    const header = `secret=whsec_****abcd,v1=${'0'.repeat(64)},payload=a25aefc6,v0=${'1'.repeat(64)},${good},t=${t},destination=we_123,v9=zz`;
    expect(verifyStripeSignature(body, header, WHSEC)).toBe(t);
    expect(() => verifyStripeSignature(body, header, WHSEC, { nowSeconds: t + 301 })).toThrow(SignatureError);
    expect(() => verifyStripeSignature(body, `t=${t},t=${t},${good}`, WHSEC)).toThrow(SignatureError);
    expect(() => verifyStripeSignature(body, header, WHSEC, { toleranceSeconds: 0 })).toThrow();
  });

  it('refuses a body above the limit (413) before reading it all', async () => {
    const r = await h.post(Buffer.alloc(1024 * 1024 + 10, 0x20), { 'stripe-signature': 't=1,v1=00' });
    expect(r.status).toBe(413);
  });

  it('a live-mode notice is refused while the key is a test key: 400, nothing granted, raised once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const d = await h.deliver('invoice.paid', s.inv.id, { livemode: true });
    expect(d.status).toBe(400);
    await h.deliver('invoice.paid', s.inv.id, { livemode: true, eventId: d.eventId });
    expect(await balanceOf(h, creatorId)).toBe(0);
    expect((await alertsOf(h, 'payment_livemode_refused')).filter((a) => a.detail.event === d.eventId)).toHaveLength(1);
  });

  it('a Connect notice (another account) is refused; an object Stripe does not have for our key is raised, not granted', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    expect((await h.deliver('invoice.paid', s.inv.id, { account: 'acct_someoneElse' })).status).toBe(400);
    // An invoice id our key cannot read (another account, another mode): 404 from Stripe, so nothing is granted. A fresh
    // notice is answered 500 (a 404 may be Stripe's lag: Stripe delivers it again; R-20, tests/payments-transient.spec.ts);
    // once older than STRIPE_NOT_FOUND_RETRY_MINUTES it is recorded and raised.
    const fresh = await h.deliver('invoice.paid', 'in_notOurs');
    expect(fresh.status).toBe(500);
    const id = 'evt_notOursOld';
    const raw = JSON.stringify({ id, object: 'event', type: 'invoice.paid', livemode: false, created: Math.floor(Date.now() / 1000) - 7200, data: { object: { id: 'in_notOurs' } } });
    const d = await h.deliver('invoice.paid', 'in_notOurs', { eventId: id, rawBody: raw });
    expect(d.body.outcome).toBe('alerted');
    expect(await balanceOf(h, creatorId)).toBe(0);
  });

  it('never trusts the notice\'s own fields: credits come from our settings, whatever its metadata or amounts say', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-03');
    // harness deliveries carry metadata.credits 999999999 and amount_paid 1 in data.object.
    await h.deliver('invoice.paid', s.inv.id);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('the same notice delivered twice, in turn and ten at once, grants once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const first = await h.deliver('invoice.paid', s.inv.id);
    const again = await h.deliver('invoice.paid', s.inv.id, { eventId: first.eventId });
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe('duplicate_event');

    const other = await h.creator();
    const so = await subscribe(h, other, '2027-01');
    const eventId = 'evt_concurrent_' + other.slice(0, 8);
    const rs = await allAtOnce(10, async (_i, ready) => {
      await ready;
      return h.deliver('invoice.paid', so.inv.id, { eventId });
    });
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.outcome === 'granted')).toHaveLength(1);
    expect(await balanceOf(h, other)).toBe(20_000 * CREDIT);
    expect((await events(other)).filter((e) => e.event_id === eventId)).toHaveLength(1);
  });

  it('two different notices about one payment (Stripe can send two events for one change) grant once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const rs = await allAtOnce(6, async (_i, ready) => {
      await ready;
      return h.deliver('invoice.paid', s.inv.id);
    });
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.outcome === 'granted')).toHaveLength(1);
    expect(rs.filter((r) => r.body.outcome === 'duplicate_payment')).toHaveLength(5);
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('notices in any order end in the same state: the subscription as Stripe has it now, the month granted once', async () => {
    const orders = [
      ['customer.subscription.created', 'checkout.session.completed', 'invoice.paid', 'customer.subscription.updated'],
      ['invoice.paid', 'customer.subscription.updated', 'checkout.session.completed', 'customer.subscription.created'],
      ['customer.subscription.updated', 'invoice.paid', 'customer.subscription.created', 'checkout.session.completed'],
    ];
    for (const order of orders) {
      const creatorId = await h.creator();
      const s = await subscribe(h, creatorId, '2027-04');
      for (const type of order) {
        const id = type.startsWith('invoice') ? s.inv.id : type.startsWith('checkout') ? s.page.sessionId : s.sub.id;
        expect((await h.deliver(type, id)).status, type).toBe(200);
      }
      expect(await activePlanFlag(h, creatorId)).toBe(true);
      expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
    }
  });

  it('an old copy of a subscription fetched before a newer one never overwrites it (cancelled stays cancelled)', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    await h.deliver('invoice.paid', s.inv.id);
    // Stripe cancels; the deleted notice is handled; then a late 'created' notice: it fetches the CURRENT state, cancelled.
    h.stripe.subscriptions.get(s.sub.id)!.status = 'canceled';
    await h.deliver('customer.subscription.deleted', s.sub.id);
    await h.deliver('customer.subscription.created', s.sub.id);
    expect(await activePlanFlag(h, creatorId)).toBe(false);
    // A copy fetched EARLIER (active) and stored later is refused by fetched_at (the receiver's own upsert statement).
    const { rows } = await h.t.pool.query(`select fetched_at from payments_subscriptions where stripe_subscription_id = $1`, [s.sub.id]);
    const stale = new Date(rows[0].fetched_at.getTime() - 60_000);
    const r = await h.t.pool.query(
      `insert into payments_subscriptions (stripe_subscription_id, creator_id, stripe_customer_id, status, fetched_at) values ($1, $2, $3, 'active', $4)
       on conflict (stripe_subscription_id) do update set status = excluded.status, fetched_at = excluded.fetched_at
       where payments_subscriptions.fetched_at < excluded.fetched_at`,
      [s.sub.id, creatorId, s.customer, stale],
    );
    expect(r.rowCount).toBe(0);
  });

  it('a crash between recording and granting leaves neither; the next delivery does both, once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    // Make the transaction fail after the credits were written and before the commit: the event's record is refused.
    await h.t.pool.query(`create or replace function pg_temp_fail() returns trigger language plpgsql as $$ begin raise exception 'crash for the test'; end $$`);
    await h.t.pool.query(`create trigger fail_once before insert on payments_events for each row execute function pg_temp_fail()`);
    const d = await h.deliver('invoice.paid', s.inv.id);
    expect(d.status).toBe(500);
    expect(await balanceOf(h, creatorId)).toBe(0);
    expect((await h.t.pool.query(`select count(*)::int as n from payments_grants where creator_id = $1`, [creatorId])).rows[0].n).toBe(0);
    await h.t.pool.query(`drop trigger fail_once on payments_events`);
    // Stripe delivers it again (same event id).
    const again = await h.deliver('invoice.paid', s.inv.id, { eventId: d.eventId });
    expect(again.body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('Stripe unreachable while fetching: 500 and nothing recorded, so Stripe delivers again', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    h.stripe.failGets = 503;
    let d;
    try {
      d = await h.deliver('invoice.paid', s.inv.id);
    } finally {
      h.stripe.failGets = null;
    }
    expect(d.status).toBe(500);
    expect((await h.t.pool.query(`select 1 from payments_events where event_id = $1`, [d.eventId])).rows).toHaveLength(0);
    expect((await h.deliver('invoice.paid', s.inv.id, { eventId: d.eventId })).body.outcome).toBe('granted');
  });

  it('an event for a customer we do not know is recorded and raised, not granted', async () => {
    const stranger = h.stripe.addSubscription({ customer: 'cus_stranger', priceId: 'price_plan_test', periodStart: at('2027-01-05'), periodEnd: at('2027-02-05') });
    const inv = h.stripe.addInvoice({ customer: 'cus_stranger', subscription: stranger.id, amountPaid: 1900, currency: 'usd', lines: [{ price: 'price_plan_test', periodStart: at('2027-01-05'), periodEnd: at('2027-02-05') }] });
    const d = await h.deliver('invoice.paid', inv.id);
    expect(d).toMatchObject({ status: 200, body: { outcome: 'alerted' } });
    expect((await alertsOf(h, 'payment_unknown_customer')).some((a) => a.detail.invoice === inv.id)).toBe(true);
    const sd = await h.deliver('customer.subscription.updated', stranger.id);
    expect(sd.body.outcome).toBe('alerted');
  });

  it('handleStripeEvent can be called by a server that verified the signature itself; it is idempotent by event id', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-05');
    const event = { id: 'evt_direct_' + creatorId.slice(0, 8), object: 'event' as const, type: 'invoice.paid', livemode: false, data: { object: { id: s.inv.id } } };
    expect((await handleStripeEvent(h.webhookDeps, event)).outcome).toBe('granted');
    expect((await handleStripeEvent(h.webhookDeps, event)).outcome).toBe('duplicate_event');
  });
});

describe('REQ-MON-08 the receiver needs only service_role\'s grants (it sets the role itself: the session pooler ignores -c role)', () => {
  let r: PaymentsHarness;
  beforeAll(async () => (r = await paymentsHarness('mon08role', { dbRole: 'service_role' })));
  afterAll(async () => r?.close());

  it('a plan month, a renewal and a pack are granted with the transaction running as service_role', async () => {
    const creatorId = await r.creator();
    const s = await subscribe(r, creatorId, '2027-01');
    const d = await r.deliver('invoice.paid', s.inv.id);
    expect(d.body.outcome, r.logs.join('\n')).toBe('granted');
    expect((await r.deliver('customer.subscription.updated', s.sub.id)).body.outcome).toBe('recorded');
    const { buyPack: buy, renew: ren } = await import('./helpers/payments');
    expect((await r.deliver('invoice.paid', ren(r, s.sub, '2027-02').id)).body.outcome).toBe('granted');
    const p = await buy(r, creatorId, 'small');
    expect((await r.deliver('checkout.session.completed', p.page.sessionId)).body.outcome).toBe('granted');
    expect(await balanceOf(r, creatorId)).toBe((5_000 + 20_000 + 5_000) * CREDIT);
  });

  it('as service_role the event and grant records cannot be changed or deleted', async () => {
    const c = await r.t.connect();
    try {
      for (const sql of [`update payments_events set outcome = 'x'`, `delete from payments_grants`, `truncate payments_events cascade`]) {
        await c.query('begin');
        await c.query('set local role service_role');
        await expect(c.query(sql), sql).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback');
      }
    } finally {
      await c.end();
    }
  });
});
