// REQ-MON-16 (decision 106: "let's just copy 11 labs"): a creator with an active plan moves to another plan from the
// credits page. The creator keeps ONE subscription: the change replaces the price of its one item, so two plans are
// never held at once.
//
// Which plan the creator has paid for now is read from Stripe: the price on the subscription's latest PAID invoice (an
// upgrade's or a month's). A change is judged against that plan, not against the item's price, which a pending
// downgrade has already changed:
//
//   dearer than the paid plan (upgrade): takes effect at once, the new plan's FULL price charged now, a new billing month
//     from today. One request: POST /v1/subscriptions/:id with the item's new price, billing_cycle_anchor[type]=now,
//     proration_behavior=none, payment_behavior=pending_if_incomplete. Stripe's pages (read 2026-12-05):
//       "To reset the billing cycle anchor to the current time, make an update request with billing_cycle_anchor.type
//        set to now. This sets the billing cycle anchor to the time of the update request. After you reset the billing
//        cycle anchor, Stripe immediately sends an invoice. [Enable proration] to credit the customer for any days
//        already paid in the previous period. Disabling proration might result in overcharging your customer."
//        (docs.stripe.com/billing/subscriptions/billing-cycle, "Reset the billing period to the current time": with
//        proration disabled the invoice is the new price in full, which is ElevenLabs' rule: "you will pay the fee for
//        your new subscription plan, and begin a new billing cycle", docs/evidence/production-choices.md 3.1);
//       "With pending updates, changes normally only apply if payment on the resulting invoice succeeds."
//        (docs.stripe.com/billing/subscriptions/pending-updates; billing_cycle_anchor and items[price] are among its
//        "Supported attributes"), so an unpaid upgrade changes nothing and never leaves the creator on a plan unpaid.
//     Measured in test mode with a test clock (docs/handover/accounts-plans-team.md): one invoice, billing_reason
//     subscription_update, the full new price, one line from the change to a month later; also on billing_mode
//     flexible, the default of this API version.
//     The credits come from that paid invoice's notice (webhook.ts): the new plan's monthly credits ADDED to what the
//     creator holds, no trim (lib/credits grantPlanChange).
//   cheaper (downgrade): takes effect at the end of the month already paid for; nothing changes until then. One request:
//     the item's new price with proration_behavior=none and no anchor reset. "If both prices have the same billing
//     periods (combination of interval and interval_count), the subscription retains the same billing dates."
//     (docs.stripe.com/billing/subscriptions/change-price, "Billing periods"); no proration, so no invoice now
//     (measured); the next renewal invoice (subscription_cycle) is at the cheaper price, and its notice turns the month
//     with the NEW plan's cap and grants the new plan's credits (the existing month path). Subscription schedules
//     (Stripe's suggestion for a change at a period's end) were not used: two requests, a phase list to carry whole,
//     and a schedule to release before any later change; the price change alone does what the row says.
//   the paid plan again while a downgrade waits: the item's price set back (proration none): the downgrade is cancelled,
//     nothing charged. A second change asked before the first took effect replaces it (the row).
//
// Idempotency: an upgrade's request is keyed by the subscription, the invoice paid last and the new price, so the same
// upgrade asked twice within Stripe's 24 hours is made once; a downgrade or its cancellation needs no key (asked again,
// it finds the item's price already as asked and sends nothing), so each carries a fresh one.
// Run under the creator's claim (claim.ts), with no database connection held while Stripe is asked, counted against the
// creator's limit on payment requests. Nothing is granted or recorded here: Stripe's notices do that (webhook.ts).
import { randomUUID } from 'node:crypto';
import type { Tx } from '../credits/db';
import { planOfPrice, readPlans, readAddresses, type PlanSetting } from './config';
import { PaymentsError, PlanNeedsPaymentError } from './errors';
import { NEEDS_PAYMENT_STATUSES } from './plan';
import { withRole } from './role';
import { CHECKOUT_WAIT_MS, claimCreator, readCheckoutLimit, releaseClaim, STRIPE_WORK_MS } from './claim';
import { isLive, listSubscriptions } from './subscriptions';
import type { StripeClient, StripeObject } from './stripe';
import type { PaymentsDeps } from './checkout';

export type PlanChangeKind = 'upgrade' | 'downgrade' | 'downgrade_cancelled' | 'unchanged';

export interface PlanChangeResult {
  kind: PlanChangeKind;
  /** The plan paid for now (our key). */
  from: string;
  /** The plan asked for. */
  to: string;
  /**
   * upgrade: 'paid' (the new plan runs now), or 'payment_pending' (the invoice was not paid at once: nothing changed;
   * Stripe keeps the change pending until it is paid or it expires). downgrade: the date it takes effect.
   */
  payment?: 'paid' | 'payment_pending';
  takesEffectAt?: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (v: unknown): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : null);

/** The price of an invoice's one line (recent API shapes first). */
function linePrice(line: any): string | null {
  return idOf(line?.pricing?.price_details?.price) ?? idOf(line?.price) ?? idOf(line?.plan);
}

/** The subscription's latest paid invoice, and the plan of its one line: what the creator has paid for now. */
async function paidPlan(stripe: StripeClient, plans: PlanSetting[], subscriptionId: string): Promise<{ invoice: string; plan: PlanSetting }> {
  const list = await stripe.request('GET', '/v1/invoices', { subscription: subscriptionId, status: 'paid', limit: 1 });
  const inv: StripeObject | undefined = Array.isArray(list.data) ? list.data[0] : undefined;
  const lines: any[] = Array.isArray(inv?.lines?.data) ? inv!.lines.data : [];
  const plan = lines.length === 1 ? planOfPrice(plans, linePrice(lines[0])) : null;
  if (!inv || !plan) throw new PaymentsError('the plan paid for now could not be read (its last paid invoice is not one line of a plan on sale)', 'stripe');
  return { invoice: inv.id, plan };
}

/**
 * REQ-MON-16: moves the creator's active plan to `planKey` (see the top of this file). Refused: `no_paid_plan` without
 * an active plan; PlanNeedsPaymentError (Stripe's portal) when the plan is overdue; `invalid` for an unknown plan or a
 * plan in another currency; `busy` and `rate_limited` as the payment pages.
 */
export async function changePlan(deps: PaymentsDeps, input: { creatorId: string; planKey: string }): Promise<PlanChangeResult> {
  const env = deps.env ?? process.env;
  const plans = readPlans(env);
  const target = plans.find((p) => p.key === input.planKey);
  if (!target) throw new PaymentsError(`no plan ${String(input.planKey)}: one of ${plans.map((p) => p.key).join(', ')}`, 'invalid');
  if (typeof input.creatorId !== 'string' || !UUID.test(input.creatorId)) throw new PaymentsError('creatorId must be a uuid', 'invalid');
  const creatorId = input.creatorId.toLowerCase();
  const customer = await withRole(deps.db, deps.dbRole, async (tx: Tx) => {
    const { rows } = await tx.query(`select stripe_customer_id from public.payments_customers where creator_id = $1`, [creatorId]);
    return rows.length ? (rows[0].stripe_customer_id as string) : null;
  });
  if (!customer) throw new PaymentsError('there is no plan to change: subscribe first', 'no_paid_plan');

  const token = await claimCreator(deps.db, deps.dbRole, creatorId, { waitMs: CHECKOUT_WAIT_MS, count: readCheckoutLimit(env) });
  try {
    const stripe = deps.stripe.within(STRIPE_WORK_MS);
    const live = (await listSubscriptions(stripe, customer)).filter((s) => isLive(s.status));
    const overdue = live.find((s) => (NEEDS_PAYMENT_STATUSES as readonly string[]).includes(s.status));
    if (overdue) {
      const pages = readAddresses(env);
      const p = await stripe.request('POST', '/v1/billing_portal/sessions', { customer, return_url: pages.portalReturnUrl });
      throw new PlanNeedsPaymentError(String(p.url), overdue.status);
    }
    const active = live.filter((s) => s.status === 'active' || s.status === 'trialing');
    if (active.length !== 1) throw new PaymentsError('there is no plan to change: subscribe first', 'no_paid_plan');
    const sub = await stripe.request('GET', `/v1/subscriptions/${encodeURIComponent(active[0].id)}`);
    const items: any[] = Array.isArray(sub.items?.data) ? sub.items.data : [];
    if (items.length !== 1) throw new PaymentsError(`subscription ${sub.id} has ${items.length} items: not changed automatically`, 'stripe');
    const item = items[0];
    const itemPrice = idOf(item.price);
    const paid = await paidPlan(stripe, plans, sub.id);
    if (paid.plan.currency !== target.currency) throw new PaymentsError('that plan is in another currency: not offered as a change', 'invalid');
    const periodEnd = typeof item.current_period_end === 'number' ? new Date(item.current_period_end * 1000) : null;

    if (target.priceId === paid.plan.priceId) {
      if (itemPrice === target.priceId) return { kind: 'unchanged', from: paid.plan.key, to: target.key };
      // A downgrade was waiting: the item's price set back, nothing charged.
      await stripe.request('POST', `/v1/subscriptions/${encodeURIComponent(sub.id)}`,
        { items: [{ id: item.id, price: target.priceId }], proration_behavior: 'none' },
        { idempotencyKey: `viralfarm-plan-restore-${randomUUID()}` });
      return { kind: 'downgrade_cancelled', from: paid.plan.key, to: target.key };
    }

    if (target.amountCents > paid.plan.amountCents) {
      const out = await stripe.request('POST', `/v1/subscriptions/${encodeURIComponent(sub.id)}`, {
        items: [{ id: item.id, price: target.priceId }],
        billing_cycle_anchor: { type: 'now' },
        proration_behavior: 'none',
        payment_behavior: 'pending_if_incomplete',
      }, { idempotencyKey: `viralfarm-plan-upgrade-${sub.id}-${paid.invoice}-${target.priceId}` });
      const applied = !out.pending_update && idOf(out.items?.data?.[0]?.price) === target.priceId;
      return { kind: 'upgrade', from: paid.plan.key, to: target.key, payment: applied ? 'paid' : 'payment_pending' };
    }

    // Cheaper (or the same price): at the end of the month paid for.
    if (itemPrice !== target.priceId) {
      await stripe.request('POST', `/v1/subscriptions/${encodeURIComponent(sub.id)}`,
        { items: [{ id: item.id, price: target.priceId }], proration_behavior: 'none' },
        { idempotencyKey: `viralfarm-plan-downgrade-${randomUUID()}` });
    }
    return { kind: 'downgrade', from: paid.plan.key, to: target.key, takesEffectAt: periodEnd ?? undefined };
  } finally {
    await releaseClaim(deps.db, deps.dbRole, creatorId, token).catch(() => {});
  }
}
