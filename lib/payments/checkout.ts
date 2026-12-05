// Opening Stripe's hosted pages for a signed-in creator: the plan's payment page, a credit pack's payment page, and the
// customer portal (cancel, change card). The caller has already established who the creator is (their session); these
// functions take the creator's id from the caller, never from the browser's request body.
//
// Nothing here grants anything: the creator returning to CHECKOUT_SUCCESS_URL proves nothing (REQ-MON-08). Credits and
// the plan's activation come only from Stripe's signed notice (webhook.ts).
import type { Db, Tx } from '../credits/db';
import { planOfPrice, readAddresses, readPacks, readPlans, type Env, type PlanSetting } from './config';
import { PaymentsError, PlanNeedsPaymentError } from './errors';
import { ACTIVE_STATUSES, NEEDS_PAYMENT_STATUSES, type ReadOptions } from './plan';
import { checkRoleName, withRole } from './role';
import { assertClaimHeld, CHECKOUT_WAIT_MS, claimCreator, readCheckoutLimit, releaseClaim, STRIPE_WORK_MS } from './claim';
import { isLive, listSubscriptions } from './subscriptions';
import { StripeApiError, type StripeClient, type StripeObject } from './stripe';

export interface PaymentsDeps {
  db: Db;
  stripe: StripeClient;
  /** Where settings are read from; process.env by default. */
  env?: Env;
  /**
   * The role every statement runs as (`set local role`, in a transaction), e.g. 'service_role': Supabase's session
   * pooler ignores a `-c role=` connection option. Unset: the connection's own role.
   */
  dbRole?: string;
}

export interface HostedPage {
  /** The address of Stripe's hosted page, to send the creator's browser to. */
  url: string;
  /** Stripe's id of the page's session (cs_...). */
  sessionId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function creatorIdOf(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new PaymentsError('creatorId must be a uuid', 'invalid');
  return v.toLowerCase();
}

async function creatorExists(tx: Tx, creatorId: string): Promise<void> {
  const { rows } = await tx.query(`select 1 from public.creators where id = $1`, [creatorId]);
  if (!rows.length) throw new PaymentsError(`no creator ${creatorId}`, 'not_found');
}

async function customerIn(tx: Tx, creatorId: string): Promise<string | null> {
  const { rows } = await tx.query(`select stripe_customer_id from public.payments_customers where creator_id = $1`, [creatorId]);
  return rows.length ? (rows[0].stripe_customer_id as string) : null;
}

/** The creator's Stripe customer id, or null when none has been made yet. */
export async function customerOf(db: Db, creatorId: string, o: ReadOptions = {}): Promise<string | null> {
  const id = creatorIdOf(creatorId);
  return withRole(db, o.dbRole, (tx) => customerIn(tx, id));
}

async function activePlanIn(tx: Tx, creatorId: string): Promise<boolean> {
  const { rows } = await tx.query(
    `select exists (select 1 from public.payments_subscriptions where creator_id = $1 and status = any($2::text[])) as active`,
    [creatorId, ACTIVE_STATUSES],
  );
  return rows[0].active === true;
}

/**
 * The creator's Stripe customer, made on first use. No name or email is sent: Stripe's page asks for the email itself.
 * Two calls at once are safe: Stripe's idempotency key (per creator) returns one customer to both within its 24 hours,
 * and the mapping's unique creator keeps one row; whichever is stored is the one used. Committed on its own, so a later
 * refusal never loses the mapping of a customer Stripe has made.
 */
export async function ensureCustomer(deps: PaymentsDeps, creatorIdIn: string): Promise<string> {
  const creatorId = creatorIdOf(creatorIdIn);
  checkRoleName(deps.dbRole);
  const existing = await withRole(deps.db, deps.dbRole, async (tx) => {
    await creatorExists(tx, creatorId);
    return customerIn(tx, creatorId);
  });
  if (existing) return existing;
  const c = await deps.stripe.request('POST', '/v1/customers', { metadata: { creator_id: creatorId } }, { idempotencyKey: `viralfarm-customer-${creatorId}` });
  if (typeof c.id !== 'string' || !c.id.startsWith('cus_')) throw new PaymentsError('Stripe returned no customer id', 'stripe');
  const stored = await withRole(deps.db, deps.dbRole, async (tx) => {
    await tx.query(`insert into public.payments_customers (creator_id, stripe_customer_id) values ($1, $2) on conflict do nothing`, [creatorId, c.id]);
    return customerIn(tx, creatorId);
  });
  if (!stored) throw new Error(`the customer mapping of ${creatorId} was not stored`);
  return stored;
}

function hostedPage(s: StripeObject, mode: 'subscription' | 'payment'): HostedPage {
  if (typeof s.id !== 'string' || !s.id.startsWith('cs_')) throw new PaymentsError('Stripe returned no checkout session id', 'stripe');
  if (s.mode !== mode) throw new PaymentsError(`Stripe returned a checkout session in mode ${String(s.mode)}, not ${mode}`, 'stripe');
  if (typeof s.url !== 'string' || !s.url.startsWith('https://')) throw new PaymentsError('Stripe returned no hosted page address', 'stripe');
  return { url: s.url, sessionId: s.id };
}

/** How long a page we opened may still be open at Stripe: at most 24 hours after it was made (Stripe's longest expiry). */
const PAGE_LIFETIME_HOURS = 25;

/** The plan pages we recorded for the creator in the last day (a short transaction of its own). */
async function recordedPlanPages(deps: PaymentsDeps, creatorId: string): Promise<string[]> {
  const { rows } = await withRole(deps.db, deps.dbRole, (tx) => tx.query(
    `select stripe_session_id from public.payments_checkouts
      where creator_id = $1 and kind = 'plan' and created_at > now() - make_interval(hours => $2)
      order by created_at desc limit 10`,
    [creatorId, PAGE_LIFETIME_HOURS],
  ));
  return rows.map((r) => r.stripe_session_id as string);
}

/**
 * Expires every plan page (subscription mode) the customer still has open at Stripe: those Stripe lists, and those we
 * recorded in the last day (in case Stripe's list lags). Stripe: "A Checkout Session can be expired when it is in one
 * of these statuses: open"; "After it expires, a customer can't complete a Checkout Session". A page that can no longer
 * be expired because it was just paid means a subscription is on its way: refused (`already_subscribed`). Run under
 * the creator's claim, with no database connection held.
 */
async function expireOpenPlanPages(stripe: StripeClient, customer: string, recorded: string[]): Promise<void> {
  const open = new Map<string, StripeObject>();
  const list = await stripe.request('GET', '/v1/checkout/sessions', { customer, status: 'open', limit: 100 });
  for (const s of (Array.isArray(list.data) ? list.data : []) as StripeObject[]) {
    if (s.mode === 'subscription' && s.status === 'open') open.set(s.id, s);
  }
  for (const id of recorded) {
    if (open.has(id)) continue;
    const s = await stripe.retrieve(`/v1/checkout/sessions/${encodeURIComponent(id)}`);
    if (s && s.status === 'open') open.set(id, s);
  }
  for (const id of open.keys()) {
    try {
      await stripe.request('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`);
    } catch (e) {
      if (!(e instanceof StripeApiError)) throw e;
      const now = await stripe.retrieve(`/v1/checkout/sessions/${encodeURIComponent(id)}`);
      if (now?.status === 'expired') continue;
      if (now?.status === 'complete') throw new PaymentsError('a plan page of this creator was just paid; the plan is on its way', 'already_subscribed');
      throw e;
    }
  }
}

/**
 * Runs `work` under the creator's claim (claim.ts): its Stripe requests within STRIPE_WORK_MS, no connection held
 * meanwhile; `record` is the short transaction that writes what Stripe answered, refused unless the claim is still
 * ours. A page Stripe made that could not be recorded is expired again (best effort), so no page stays open unrecorded.
 */
async function underClaim(
  deps: PaymentsDeps,
  creatorId: string,
  work: (stripe: StripeClient) => Promise<{ page: HostedPage; record: (tx: Tx) => Promise<unknown> }>,
): Promise<HostedPage> {
  const env = deps.env ?? process.env;
  const token = await claimCreator(deps.db, deps.dbRole, creatorId, { waitMs: CHECKOUT_WAIT_MS, count: readCheckoutLimit(env) });
  try {
    const stripe = deps.stripe.within(STRIPE_WORK_MS);
    const { page, record } = await work(stripe);
    try {
      await withRole(deps.db, deps.dbRole, async (tx) => {
        await assertClaimHeld(tx, creatorId, token);
        await record(tx);
      });
    } catch (e) {
      await deps.stripe.within(10_000).request('POST', `/v1/checkout/sessions/${encodeURIComponent(page.sessionId)}/expire`).catch(() => {});
      throw e;
    }
    return page;
  } finally {
    await releaseClaim(deps.db, deps.dbRole, creatorId, token).catch(() => {});
  }
}

/** Stripe's hosted portal for a customer. */
async function portalFor(deps: PaymentsDeps, customer: string): Promise<{ url: string }> {
  const pages = readAddresses(deps.env ?? process.env);
  const s = await deps.stripe.request('POST', '/v1/billing_portal/sessions', { customer, return_url: pages.portalReturnUrl });
  if (typeof s.url !== 'string' || !s.url.startsWith('https://')) throw new PaymentsError('Stripe returned no portal address', 'stripe');
  return { url: s.url };
}

/** The plan asked for: by key; with one plan on sale the key may be left out. */
function choosePlan(plans: PlanSetting[], key: string | undefined): PlanSetting {
  if (key === undefined || key === null || key === '') {
    if (plans.length === 1) return plans[0];
    throw new PaymentsError(`name the plan: one of ${plans.map((p) => p.key).join(', ')}`, 'invalid');
  }
  const plan = plans.find((p) => p.key === key);
  if (!plan) throw new PaymentsError(`no plan ${String(key)}: one of ${plans.map((p) => p.key).join(', ')}`, 'invalid');
  return plan;
}

/**
 * REQ-MON-07: the plan's hosted payment page, in subscription mode, for the recurring price of the plan asked for
 * (`planKey`, decision 103; may be left out while one plan is on sale), quantity one. A creator never holds two
 * subscriptions that charge:
 *   - refused (`already_subscribed`, a plain message naming their plan: changing plan is changePlan's, REQ-MON-16) when Stripe holds
 *     an active or trialing subscription of theirs (read from Stripe
 *     now, so a notice not yet arrived changes nothing), or a plan page of theirs was paid while this call ran;
 *   - refused with `PlanNeedsPaymentError` (code `plan_needs_payment`, carrying `portalUrl`) when Stripe holds a
 *     subscription of theirs that is past_due, unpaid, incomplete or paused: they pay it in the portal;
 *   - any plan page of theirs still open at Stripe is expired before the new one is opened, so two tabs or a double
 *     click leave one page that can be paid.
 * All of it under the creator's claim (claim.ts; the receiver takes the same one when it settles a second
 * subscription), so two calls at once run one after the other; no database connection or lock is held while Stripe is
 * asked. Counted against the per-creator limit on payment pages (CHECKOUT_LIMIT): CheckoutLimitError beyond it;
 * ClaimBusyError when another payment request of the creator did not finish within CHECKOUT_WAIT_MS.
 */
export async function startPlanCheckout(deps: PaymentsDeps, input: { creatorId: string; planKey?: string }): Promise<HostedPage> {
  const env = deps.env ?? process.env;
  const plans = readPlans(env);
  const plan = choosePlan(plans, input.planKey);
  const pages = readAddresses(env);
  const creatorId = creatorIdOf(input.creatorId);
  const customer = await ensureCustomer(deps, creatorId);
  return underClaim(deps, creatorId, async (stripe) => {
    // Stripe's current list decides, not our copy (a notice may not have arrived yet, in either direction).
    const live = (await listSubscriptions(stripe, customer)).filter((s) => isLive(s.status));
    const active = live.find((s) => s.status === 'active' || s.status === 'trialing');
    if (active) {
      // A second subscription is never opened. Moving to another plan is changePlan's (REQ-MON-16, change.ts).
      const current = planOfPrice(plans, active.priceId);
      const name = current ? `the ${current.key} plan` : 'a plan';
      throw new PaymentsError(
        `You already have ${name}. To move to another plan, use "Change plan" on the credits page. Nothing was opened and nothing was charged.`,
        'already_subscribed',
      );
    }
    const overdue = live.find((s) => (NEEDS_PAYMENT_STATUSES as readonly string[]).includes(s.status));
    if (overdue) throw new PlanNeedsPaymentError((await portalFor({ ...deps, stripe }, customer)).url, overdue.status);
    await expireOpenPlanPages(stripe, customer, await recordedPlanPages(deps, creatorId));
    const s = await stripe.request('POST', '/v1/checkout/sessions', {
      mode: 'subscription',
      customer,
      client_reference_id: creatorId,
      line_items: [{ price: plan.priceId, quantity: 1 }],
      success_url: pages.successUrl,
      cancel_url: pages.cancelUrl,
      // For people reading Stripe's dashboard only: the webhook never reads metadata.
      metadata: { creator_id: creatorId, kind: 'plan' },
      subscription_data: { metadata: { creator_id: creatorId } },
    });
    const page = hostedPage(s, 'subscription');
    return {
      page,
      record: (tx) => tx.query(
        `insert into public.payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, price_id, amount_cents, currency, had_paid_plan)
         values ($1, $2, $3, 'plan', $4, $5, $6, false)`,
        [page.sessionId, creatorId, customer, plan.priceId, plan.amountCents, plan.currency],
      ),
    };
  });
}

/**
 * REQ-MON-13: a credit pack's hosted payment page (one-off payment, quantity one, not adjustable). Refused
 * (`no_paid_plan`) unless the creator has an active plan. The pack's credits and price are recorded here, from our
 * settings, with the page; the webhook grants what is recorded, never what the notice says. Under the creator's claim
 * and counted against the same limit as the plan's page.
 */
export async function startPackCheckout(deps: PaymentsDeps, input: { creatorId: string; packKey: string }): Promise<HostedPage> {
  const env = deps.env ?? process.env;
  const pack = readPacks(env, readPlans(env)).find((p) => p.key === input.packKey);
  if (!pack) throw new PaymentsError(`no credit pack ${String(input.packKey)} in CREDIT_PACKS`, 'invalid');
  const pages = readAddresses(env);
  const creatorId = creatorIdOf(input.creatorId);
  await withRole(deps.db, deps.dbRole, async (tx) => {
    await creatorExists(tx, creatorId);
    if (!(await activePlanIn(tx, creatorId))) throw new PaymentsError('extra credits are sold only on a paid plan (REQ-MON-13)', 'no_paid_plan');
  });
  const customer = await ensureCustomer(deps, creatorId);
  return underClaim(deps, creatorId, async (stripe) => {
    const s = await stripe.request('POST', '/v1/checkout/sessions', {
      mode: 'payment',
      customer,
      client_reference_id: creatorId,
      line_items: [{ price: pack.priceId, quantity: 1 }],
      success_url: pages.successUrl,
      cancel_url: pages.cancelUrl,
      metadata: { creator_id: creatorId, kind: 'pack', pack: pack.key },
      payment_intent_data: { metadata: { creator_id: creatorId, pack: pack.key } },
    });
    const page = hostedPage(s, 'payment');
    return {
      page,
      record: (tx) => tx.query(
        `insert into public.payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, pack_key, price_id, amount_cents, currency, credits, had_paid_plan)
         values ($1, $2, $3, 'pack', $4, $5, $6, $7, $8, true)`,
        [page.sessionId, creatorId, customer, pack.key, pack.priceId, pack.amountCents, pack.currency, pack.credits],
      ),
    };
  });
}

/** Stripe's hosted customer portal (cancel the plan, change the card). Needs a customer: one who has paid before. */
export async function startPortal(deps: PaymentsDeps, input: { creatorId: string }): Promise<{ url: string }> {
  readAddresses(deps.env ?? process.env);
  const creatorId = creatorIdOf(input.creatorId);
  const customer = await customerOf(deps.db, creatorId, { dbRole: deps.dbRole });
  if (!customer) throw new PaymentsError('this creator has no Stripe customer yet: nothing to manage', 'not_found');
  return portalFor(deps, customer);
}
