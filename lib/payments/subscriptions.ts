// A creator's subscriptions as Stripe holds them now, and the rule that a creator never holds two that charge.
//
// Stripe's API (docs.stripe.com/api, read 2026-12-05):
//   - List subscriptions, `status=all`: "Passing in a value of `all` will return subscriptions of all statuses."
//   - Cancel a subscription (DELETE /v1/subscriptions/:id): "Cancels a customer's subscription immediately. The customer
//     won't be charged again for the subscription." `prorate` and `invoice_now` both default to false (no credit note,
//     no final invoice). "After it's canceled, the subscription is largely immutable. You can still update its metadata
//     and `cancellation_details`."
// The duplicate's paid invoice is NOT refunded here: refunds are by hand for the pilot (DECISIONS-PENDING 92); the
// receiver raises it (`payment_duplicate_subscription_paid`) with the invoice and amount, and grants nothing for it.
import { PaymentsError } from './errors';
import { LIVE_STATUSES } from './plan';
import { StripeApiError, type StripeClient, type StripeObject } from './stripe';

/** Written into `cancellation_details.comment` of a subscription we cancel as a duplicate; read back on later notices. */
export const DUPLICATE_MARKER = 'viralfarm: second subscription of one creator, cancelled automatically';

export interface SubscriptionCopy {
  id: string;
  customer: string;
  status: string;
  priceId: string | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: Date | null;
  /** Stripe's `created` (seconds); 0 when absent. */
  created: number;
  /** True when we cancelled it as a creator's second subscription (our marker in its cancellation comment). */
  cancelledAsDuplicate: boolean;
  fetchedAt: Date;
}

const idOf = (v: unknown): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : null);

export function toCopy(s: StripeObject): SubscriptionCopy {
  const item = s.items?.data?.[0];
  const end = item?.current_period_end ?? s.current_period_end ?? null;
  return {
    id: s.id,
    customer: idOf(s.customer) ?? '',
    status: String(s.status),
    priceId: idOf(item?.price) ?? null,
    currentPeriodEnd: typeof end === 'number' ? new Date(end * 1000) : null,
    cancelAtPeriodEnd: s.cancel_at_period_end === true,
    canceledAt: typeof s.canceled_at === 'number' ? new Date(s.canceled_at * 1000) : null,
    created: typeof s.created === 'number' ? s.created : 0,
    cancelledAsDuplicate: s.cancellation_details?.comment === DUPLICATE_MARKER,
    fetchedAt: new Date(),
  };
}

export async function fetchSubscription(stripe: StripeClient, id: string | null): Promise<SubscriptionCopy | null> {
  if (!id) return null;
  const s = await stripe.retrieve(`/v1/subscriptions/${encodeURIComponent(id)}`);
  return s ? toCopy(s) : null;
}

export const isLive = (status: string) => (LIVE_STATUSES as readonly string[]).includes(status);

/** Every subscription of the customer, whatever its status. More than 100 is refused rather than half-read. */
export async function listSubscriptions(stripe: StripeClient, customer: string): Promise<SubscriptionCopy[]> {
  const list = await stripe.request('GET', '/v1/subscriptions', { customer, status: 'all', limit: 100 });
  if (!Array.isArray(list.data)) throw new PaymentsError('Stripe returned no subscription list', 'stripe');
  if (list.has_more === true) throw new PaymentsError(`customer ${customer} has more than 100 subscriptions: not decided automatically`, 'stripe');
  return (list.data as StripeObject[]).map(toCopy).filter((s) => s.customer === customer);
}

/** Good standing first (active, trialing), then overdue or paused, then waiting for a first payment; then the oldest. */
function rank(s: SubscriptionCopy): number {
  if (s.status === 'active' || s.status === 'trialing') return 0;
  if (s.status === 'incomplete') return 2;
  return 1;
}

export function keeperOf(live: SubscriptionCopy[]): SubscriptionCopy | null {
  return [...live].sort((a, b) => rank(a) - rank(b) || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
}

export interface Settled {
  /** The one live subscription kept (null when none is live). */
  keeper: string | null;
  /** Copies of the subscriptions cancelled now, as Stripe returned them. */
  cancelled: SubscriptionCopy[];
}

/**
 * Makes sure the customer holds at most one live subscription: every other live one is cancelled at Stripe now, the
 * keeper chosen by `keeperOf`. Idempotent: a subscription already cancelled (by another notice) is read back. Callers
 * run this while holding the creator's lock, so two notices never choose differently at the same time.
 */
export async function settleDuplicates(stripe: StripeClient, customer: string): Promise<Settled> {
  const live = (await listSubscriptions(stripe, customer)).filter((s) => isLive(s.status));
  const keeper = keeperOf(live);
  const cancelled: SubscriptionCopy[] = [];
  for (const s of live) {
    if (s.id === keeper?.id) continue;
    let out: StripeObject | null;
    try {
      out = await stripe.request('DELETE', `/v1/subscriptions/${encodeURIComponent(s.id)}`, { cancellation_details: { comment: DUPLICATE_MARKER } });
    } catch (e) {
      if (!(e instanceof StripeApiError)) throw e;
      out = await stripe.retrieve(`/v1/subscriptions/${encodeURIComponent(s.id)}`);
      if (!out || out.status !== 'canceled') throw e;
    }
    const copy = toCopy(out);
    if (copy.status !== 'canceled') throw new PaymentsError(`Stripe did not cancel subscription ${s.id} (status ${copy.status})`, 'stripe');
    // Cancelled by us now, whatever the comment Stripe echoes back.
    cancelled.push({ ...copy, cancelledAsDuplicate: true });
  }
  return { keeper: keeper?.id ?? null, cancelled };
}
