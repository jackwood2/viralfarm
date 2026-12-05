// docs/DECISIONS-REVIEW.md R-20 (REQ-MON-08, REQ-MON-12): a momentary "not found" or another transient error from
// Stripe must not mark a paid notice as handled for good. After the notice's own account and mode were checked, a 404
// for the object it names is taken as "does not exist for our account" only once the event is older than
// STRIPE_NOT_FOUND_RETRY_MINUTES (default 60); before that, and on any other failure (5xx, 429, no answer), the receiver
// answers 500, records nothing, and Stripe delivers again. Stripe (docs.stripe.com/webhooks, "Fix HTTP status codes"
// and "Automatic retries", read 2026-12-05): a 3xx, 4xx, 5xx, a timeout or no connection is a failed delivery;
// "Stripe attempts to deliver events to your destination for up to three days with an exponential back off in live
// mode"; "We retry event deliveries created in a sandbox three times over the course of a few hours."
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { paymentsHarness, subscribe, balanceOf, alertsOf, type PaymentsHarness } from './helpers/payments';
import { CREDIT } from './helpers/credits-db';

let h: PaymentsHarness;
beforeAll(async () => (h = await paymentsHarness('ptransient')));
afterAll(async () => h?.close());

const recorded = async (eventId: string) => (await h.t.pool.query(`select outcome from payments_events where event_id = $1`, [eventId])).rows;

/** A signed delivery of an event created `ageSeconds` ago. */
function eventBody(type: string, objectId: string, ageSeconds: number, eventId = `evt_${randomBytes(10).toString('hex')}`) {
  return {
    eventId,
    rawBody: JSON.stringify({ id: eventId, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000) - ageSeconds, api_version: '2026-11-18.endive', data: { object: { id: objectId } } }),
  };
}

describe('a transient answer from Stripe is not a handled notice', () => {
  it('a 404 for a fresh event: 500, nothing recorded; delivered again once Stripe has the object: granted', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    const inv = h.stripe.invoices.get(s.inv.id)!;
    h.stripe.invoices.delete(s.inv.id);
    const d = await h.deliver('invoice.paid', s.inv.id);
    expect(d.status).toBe(500);
    expect(await recorded(d.eventId)).toEqual([]);
    expect((await alertsOf(h, 'payment_unknown_object')).some((a) => a.detail.invoice === s.inv.id)).toBe(false);
    h.stripe.invoices.set(s.inv.id, inv);
    const again = await h.deliver('invoice.paid', s.inv.id, { eventId: d.eventId });
    expect(again.body.outcome).toBe('granted');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });

  it('a 404 for an event older than STRIPE_NOT_FOUND_RETRY_MINUTES: the object does not exist for our account: recorded and raised', async () => {
    const e = eventBody('invoice.paid', 'in_doesnotexist', 2 * 3600);
    const d = await h.deliver('invoice.paid', 'in_doesnotexist', { eventId: e.eventId, rawBody: e.rawBody });
    expect(d.status).toBe(200);
    expect(d.body.outcome).toBe('alerted');
    expect(await recorded(e.eventId)).toEqual([{ outcome: 'alerted' }]);
    expect((await alertsOf(h, 'payment_unknown_object')).some((a) => a.detail.invoice === 'in_doesnotexist')).toBe(true);
  });

  it('the window is a setting; an event with no `created` is judged as old (nothing to wait for)', async () => {
    const short = await paymentsHarness('ptransient2', { env: { STRIPE_NOT_FOUND_RETRY_MINUTES: '1' } });
    try {
      const e = eventBody('customer.subscription.deleted', 'sub_gone', 120);
      expect((await short.deliver('customer.subscription.deleted', 'sub_gone', { eventId: e.eventId, rawBody: e.rawBody })).body.outcome).toBe('alerted');
      const fresh = eventBody('customer.subscription.deleted', 'sub_gone2', 10);
      expect((await short.deliver('customer.subscription.deleted', 'sub_gone2', { eventId: fresh.eventId, rawBody: fresh.rawBody })).status).toBe(500);
      const id = `evt_${randomBytes(10).toString('hex')}`;
      const raw = JSON.stringify({ id, object: 'event', type: 'charge.refunded', livemode: false, data: { object: { id: 'ch_gone' } } });
      expect((await short.deliver('charge.refunded', 'ch_gone', { eventId: id, rawBody: raw })).body.outcome).toBe('alerted');
      await expect(paymentsHarness('ptransient3', { env: { STRIPE_NOT_FOUND_RETRY_MINUTES: 'soon' } }).then(async (x) => {
        try { return (await x.deliver('invoice.paid', 'in_x')).status; } finally { await x.close(); }
      })).resolves.toBe(500);
    } finally {
      await short.close();
    }
  });

  it('a 5xx or a 429 from Stripe: 500, nothing recorded, nothing granted; the next delivery grants once', async () => {
    const creatorId = await h.creator();
    const s = await subscribe(h, creatorId, '2027-01');
    for (const status of [500, 503, 429]) {
      h.stripe.failGets = status;
      const d = await h.deliver('invoice.paid', s.inv.id, { eventId: `evt_transient${status}` });
      expect(d.status).toBe(500);
      expect(await recorded(d.eventId)).toEqual([]);
    }
    h.stripe.failGets = null;
    expect((await h.deliver('invoice.paid', s.inv.id, { eventId: 'evt_transient500' })).body.outcome).toBe('granted');
    expect((await h.deliver('invoice.paid', s.inv.id, { eventId: 'evt_transient429' })).body.outcome).toBe('duplicate_payment');
    expect(await balanceOf(h, creatorId)).toBe(20_000 * CREDIT);
  });
});
