// What we hold about a creator's plan, as Stripe's notices last told us (payments_subscriptions).
import type { Db } from '../credits/db';
import { planOfPrice, readPlans, type Env } from './config';
import { PaymentsError } from './errors';
import { withRole } from './role';

/** The Stripe statuses that count as an active paid plan. `past_due` does not (a renewal failed): an owner's decision to confirm. */
export const ACTIVE_STATUSES = ['active', 'trialing'] as const;

/**
 * The Stripe statuses of a subscription that is still alive: it charges, or will charge once paid. A creator holds at
 * most one (a second is cancelled at Stripe). `canceled` and `incomplete_expired` never charge again (Stripe:
 * incomplete_expired "These subscriptions don't bill customers").
 */
export const LIVE_STATUSES = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'] as const;

/** Live but not in good standing: the creator is sent to the portal to pay, never to a second subscription. */
export const NEEDS_PAYMENT_STATUSES = ['past_due', 'unpaid', 'incomplete', 'paused'] as const;

/** `dbRole`: the role every statement runs as (`set local role`, in a transaction); see role.ts. */
export interface ReadOptions {
  dbRole?: string;
  /** Where the plans setting is read from (planFor's `planKey`); process.env by default. */
  env?: Env;
}

export interface CreatorPlan {
  /** True when one of the creator's subscriptions is active. */
  active: boolean;
  /** The status of the subscription shown (the active one, else the latest): null when the creator never subscribed. */
  status: string | null;
  /** When the current period ends: the renewal date, or the end date when `cancelAtPeriodEnd`. */
  renewsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  /**
   * Which plan (decision 103): the key, in the plans setting, of the shown subscription's price; null when the creator
   * never subscribed, or the price is no longer in the setting, or payments are not configured on this server.
   */
  planKey: string | null;
  /**
   * REQ-MON-16: the plan paid for now (the price of the creator's latest plan grant: a month's or an upgrade's), when it
   * differs from `planKey` because a downgrade waits for the end of the paid month; null otherwise.
   */
  paidPlanKey: string | null;
  /** When the waiting downgrade to `planKey` takes effect (the period's end); null when none waits. */
  changesAt: Date | null;
}

/** The plan key of a Stripe price, or null (never throws: a server without payments settings reads null). */
function planKeyOf(price: string | null, env: Env): string | null {
  try {
    return planOfPrice(readPlans(env), price)?.key ?? null;
  } catch {
    return null;
  }
}

export async function hasActivePlan(db: Db, creatorId: string, o: ReadOptions = {}): Promise<boolean> {
  const { rows } = await withRole(db, o.dbRole, (tx) => tx.query(
    `select exists (select 1 from public.payments_subscriptions where creator_id = $1 and status = any($2::text[])) as active`,
    [creatorId, ACTIVE_STATUSES],
  ));
  return rows[0].active === true;
}

/**
 * For a future page: the creator's plan, without any Stripe id (the plan is named by our key, `planKey`). Creator-scoped: the caller passes the id of the
 * creator signed in (a creator's own database session can read the same through the `creator_plans` view).
 */
export async function planFor(db: Db, creatorId: string, o: ReadOptions = {}): Promise<CreatorPlan> {
  if (typeof creatorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(creatorId)) throw new PaymentsError('creatorId must be a uuid', 'invalid');
  const { rows } = await withRole(db, o.dbRole, (tx) => tx.query(
    `select status, current_period_end, cancel_at_period_end, price_id
       from public.payments_subscriptions
      where creator_id = $1
      order by (status = any($2::text[])) desc, current_period_end desc nulls last, created_at desc
      limit 1`,
    [creatorId, ACTIVE_STATUSES],
  ));
  if (!rows.length) return { active: false, status: null, renewsAt: null, cancelAtPeriodEnd: false, planKey: null, paidPlanKey: null, changesAt: null };
  const r = rows[0];
  const env = o.env ?? process.env;
  const active = (ACTIVE_STATUSES as readonly string[]).includes(r.status);
  const paid = await withRole(db, o.dbRole, (tx) => tx.query(
    `select price_id from public.payments_grants where creator_id = $1 and kind in ('plan_month', 'plan_change') and price_id is not null
      order by created_at desc, id desc limit 1`,
    [creatorId],
  ));
  const paidPrice: string | null = paid.rows[0]?.price_id ?? null;
  // A waiting downgrade: the subscription's price is another, not dearer, plan's than the one paid for (a dearer one is
  // an upgrade whose paid invoice's notice has not arrived yet).
  let waiting = active && paidPrice !== null && r.price_id !== null && paidPrice !== r.price_id;
  if (waiting) {
    try {
      const plans = readPlans(env);
      const now = planOfPrice(plans, r.price_id);
      const was = planOfPrice(plans, paidPrice);
      waiting = now !== null && was !== null && now.amountCents <= was.amountCents;
    } catch {
      waiting = false;
    }
  }
  return {
    active,
    status: r.status,
    renewsAt: r.current_period_end ?? null,
    cancelAtPeriodEnd: r.cancel_at_period_end === true,
    planKey: planKeyOf(r.price_id ?? null, env),
    paidPlanKey: waiting ? planKeyOf(paidPrice, env) : null,
    changesAt: waiting ? (r.current_period_end ?? null) : null,
  };
}
