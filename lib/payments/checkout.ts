// Opening Stripe's hosted pages for a signed-in creator: the plan's payment page, a credit pack's payment page, and the
// customer portal (cancel, change card). The caller has already established who the creator is (their session); these
// functions take the creator's id from the caller, never from the browser's request body.
//
// Nothing here grants anything: the creator returning to CHECKOUT_SUCCESS_URL proves nothing (REQ-MON-08). Credits and
// the plan's activation come only from Stripe's signed notice (webhook.ts).
import type { Db } from '../credits/db';
import { readAddresses, readPacks, readPlan, type Env } from './config';
import { PaymentsError } from './errors';
import { hasActivePlan } from './plan';
import type { StripeClient, StripeObject } from './stripe';

export interface PaymentsDeps {
  db: Db;
  stripe: StripeClient;
  /** Where settings are read from; process.env by default. */
  env?: Env;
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

async function creatorExists(db: Db, creatorId: string): Promise<void> {
  const { rows } = await db.query(`select 1 from public.creators where id = $1`, [creatorId]);
  if (!rows.length) throw new PaymentsError(`no creator ${creatorId}`, 'not_found');
}

/** The creator's Stripe customer id, or null when none has been made yet. */
export async function customerOf(db: Db, creatorId: string): Promise<string | null> {
  const { rows } = await db.query(`select stripe_customer_id from public.payments_customers where creator_id = $1`, [creatorIdOf(creatorId)]);
  return rows.length ? (rows[0].stripe_customer_id as string) : null;
}

/**
 * The creator's Stripe customer, made on first use. No name or email is sent: Stripe's page asks for the email itself.
 * Two calls at once are safe: Stripe's idempotency key (per creator) returns one customer to both within its 24 hours,
 * and the mapping's unique creator keeps one row; whichever is stored is the one used.
 */
export async function ensureCustomer(deps: PaymentsDeps, creatorIdIn: string): Promise<string> {
  const creatorId = creatorIdOf(creatorIdIn);
  const existing = await customerOf(deps.db, creatorId);
  if (existing) return existing;
  await creatorExists(deps.db, creatorId);
  const c = await deps.stripe.request('POST', '/v1/customers', { metadata: { creator_id: creatorId } }, { idempotencyKey: `viralfarm-customer-${creatorId}` });
  if (typeof c.id !== 'string' || !c.id.startsWith('cus_')) throw new PaymentsError('Stripe returned no customer id', 'stripe');
  await deps.db.query(`insert into public.payments_customers (creator_id, stripe_customer_id) values ($1, $2) on conflict do nothing`, [creatorId, c.id]);
  const stored = await customerOf(deps.db, creatorId);
  if (!stored) throw new Error(`the customer mapping of ${creatorId} was not stored`);
  return stored;
}

function hostedPage(s: StripeObject, mode: 'subscription' | 'payment'): HostedPage {
  if (typeof s.id !== 'string' || !s.id.startsWith('cs_')) throw new PaymentsError('Stripe returned no checkout session id', 'stripe');
  if (s.mode !== mode) throw new PaymentsError(`Stripe returned a checkout session in mode ${String(s.mode)}, not ${mode}`, 'stripe');
  if (typeof s.url !== 'string' || !s.url.startsWith('https://')) throw new PaymentsError('Stripe returned no hosted page address', 'stripe');
  return { url: s.url, sessionId: s.id };
}

/**
 * REQ-MON-07: the plan's hosted payment page, in subscription mode, for the one configured recurring price, quantity
 * one. A creator who already has an active plan is refused (`already_subscribed`): they manage it in the portal.
 */
export async function startPlanCheckout(deps: PaymentsDeps, input: { creatorId: string }): Promise<HostedPage> {
  const env = deps.env ?? process.env;
  const plan = readPlan(env);
  const pages = readAddresses(env);
  const creatorId = creatorIdOf(input.creatorId);
  await creatorExists(deps.db, creatorId);
  if (await hasActivePlan(deps.db, creatorId)) throw new PaymentsError('this creator already has an active plan; open the portal to change it', 'already_subscribed');
  const customer = await ensureCustomer(deps, creatorId);
  const s = await deps.stripe.request('POST', '/v1/checkout/sessions', {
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
  await deps.db.query(
    `insert into public.payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, price_id, amount_cents, currency, had_paid_plan)
     values ($1, $2, $3, 'plan', $4, $5, $6, false)`,
    [page.sessionId, creatorId, customer, plan.priceId, plan.amountCents, plan.currency],
  );
  return page;
}

/**
 * REQ-MON-13: a credit pack's hosted payment page (one-off payment, quantity one, not adjustable). Refused
 * (`no_paid_plan`) unless the creator has an active plan. The pack's credits and price are recorded here, from our
 * settings, with the page; the webhook grants what is recorded, never what the notice says.
 */
export async function startPackCheckout(deps: PaymentsDeps, input: { creatorId: string; packKey: string }): Promise<HostedPage> {
  const env = deps.env ?? process.env;
  const plan = readPlan(env);
  const pack = readPacks(env, plan).find((p) => p.key === input.packKey);
  if (!pack) throw new PaymentsError(`no credit pack ${String(input.packKey)} in CREDIT_PACKS`, 'invalid');
  const pages = readAddresses(env);
  const creatorId = creatorIdOf(input.creatorId);
  await creatorExists(deps.db, creatorId);
  if (!(await hasActivePlan(deps.db, creatorId))) throw new PaymentsError('extra credits are sold only on a paid plan (REQ-MON-13)', 'no_paid_plan');
  const customer = await ensureCustomer(deps, creatorId);
  const s = await deps.stripe.request('POST', '/v1/checkout/sessions', {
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
  await deps.db.query(
    `insert into public.payments_checkouts (stripe_session_id, creator_id, stripe_customer_id, kind, pack_key, price_id, amount_cents, currency, credits, had_paid_plan)
     values ($1, $2, $3, 'pack', $4, $5, $6, $7, $8, true)`,
    [page.sessionId, creatorId, customer, pack.key, pack.priceId, pack.amountCents, pack.currency, pack.credits],
  );
  return page;
}

/** Stripe's hosted customer portal (cancel the plan, change the card). Needs a customer: one who has paid before. */
export async function startPortal(deps: PaymentsDeps, input: { creatorId: string }): Promise<{ url: string }> {
  const pages = readAddresses(deps.env ?? process.env);
  const creatorId = creatorIdOf(input.creatorId);
  const customer = await customerOf(deps.db, creatorId);
  if (!customer) throw new PaymentsError('this creator has no Stripe customer yet: nothing to manage', 'not_found');
  const s = await deps.stripe.request('POST', '/v1/billing_portal/sessions', { customer, return_url: pages.portalReturnUrl });
  if (typeof s.url !== 'string' || !s.url.startsWith('https://')) throw new PaymentsError('Stripe returned no portal address', 'stripe');
  return { url: s.url };
}
