// The settings lib/payments reads. None has a product value here: the owner sets them (README.md). Each is read
// when needed, from process.env or the `env` a caller passes, and a missing or malformed one throws
// PaymentsError('config') naming it, before anything is sent to Stripe or written.
//
// The number of credits a payment buys is decided HERE, by price id, from our own settings: the plan's monthlyCredits
// (passed to lib/credits' startBillingMonth) for a plan, and CREDIT_PACKS for a pack. Nothing in a Stripe notice
// (metadata, descriptions) is ever read for it.
//
// Plans are a LIST (decision 103): PLANS, a JSON list of {key, priceId, priceCents, currency, monthlyCredits,
// rolloverCapCredits, planEndKeepCredits}. Without PLANS, the old single-plan settings (STRIPE_PLAN_PRICE_ID,
// PLAN_PRICE_CENTS, PLAN_CURRENCY, PLAN_MONTHLY_CREDITS, ROLLOVER_CAP_CREDITS, and PLAN_END_KEEP_CREDITS, 0 when unset) are read as a list of one plan, key "plan", so nothing
// configured before breaks. Setting both forms is refused (which one wins would be a guess).
import { PaymentsError } from './errors';

export type Env = Record<string, string | undefined>;

export interface PlanSetting {
  /** Our name for the plan, as the page asks for it ("plan" for the old single-plan settings). */
  key: string;
  /** The plan's recurring monthly Stripe price (tools/payments/setup-stripe.ts prints it). */
  priceId: string;
  /** What that price charges a month, in the currency's smallest unit. A paid invoice must match it. */
  amountCents: number;
  /** Lower-case ISO code. */
  currency: string;
  /** Whole credits a paid month of this plan grants (REQ-MON-12). */
  monthlyCredits: number;
  /** Most plan credits carried into the next month on this plan (REQ-MON-14). */
  rolloverCapCredits: number;
  /**
   * Plan credits a creator keeps, with no time limit, when this plan ends (decisions 102, 112: 0, or a number). In PLANS
   * it is required; with the old single-plan settings it is PLAN_END_KEEP_CREDITS, 0 when unset (ElevenLabs' rule,
   * decision 106: unused plan credits are lost on cancelling).
   */
  planEndKeepCredits: number;
}

export interface PackSetting {
  /** Our name for the pack, as the page asks for it. */
  key: string;
  /** Whole credits the pack adds (REQ-MON-13). */
  credits: number;
  /** Its one-off Stripe price. */
  priceId: string;
  amountCents: number;
  currency: string;
}

export interface PageAddresses {
  successUrl: string;
  cancelUrl: string;
  portalReturnUrl: string;
}

function raw(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new PaymentsError(`${name} is not set (lib/payments/README.md)`, 'config');
  return v.trim();
}

function wholeAtLeastZero(v: unknown, name: string): number {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new PaymentsError(`${name} must be a whole number of at least 0`, 'config');
  return n;
}

const isSet = (env: Env, name: string) => env[name] !== undefined && (env[name] as string).trim() !== '';

function wholePositive(v: unknown, name: string): number {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new PaymentsError(`${name} must be a whole number of at least 1`, 'config');
  return n;
}

function currency(v: unknown, name: string): string {
  if (typeof v !== 'string' || !/^[a-z]{3}$/.test(v.trim())) throw new PaymentsError(`${name} must be a lower-case three-letter currency code`, 'config');
  return v.trim();
}

function priceId(v: unknown, name: string): string {
  if (typeof v !== 'string' || !/^price_[A-Za-z0-9_]{1,200}$/.test(v.trim())) throw new PaymentsError(`${name} must be a Stripe price id (price_...)`, 'config');
  return v.trim();
}

function address(env: Env, name: string): string {
  const v = raw(env, name);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new PaymentsError(`${name} must be an absolute http(s) address`, 'config');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new PaymentsError(`${name} must be an absolute http(s) address`, 'config');
  return v;
}

/**
 * STRIPE_SECRET_KEY, refused unless it is a TEST secret key (sk_test_...): the owner's decision for now
 * (DECISIONS-PENDING 92). The value is never put in an error, a log or a file.
 */
export function readSecretKey(env: Env = process.env): string {
  const v = env.STRIPE_SECRET_KEY;
  if (v === undefined || v.trim() === '') throw new PaymentsError('STRIPE_SECRET_KEY is not set', 'config');
  return assertTestKey(v.trim());
}

export function assertTestKey(key: string): string {
  if (!/^sk_test_[A-Za-z0-9_]+$/.test(key)) {
    throw new PaymentsError('STRIPE_SECRET_KEY is not a Stripe TEST secret key (sk_test_...): lib/payments runs in test mode only', 'not_test_mode');
  }
  return key;
}

/** STRIPE_WEBHOOK_SECRET: the endpoint's signing secret (whsec_...). */
export function readWebhookSecret(env: Env = process.env): string {
  const v = raw(env, 'STRIPE_WEBHOOK_SECRET');
  if (!/^whsec_[A-Za-z0-9_+/=]+$/.test(v)) throw new PaymentsError('STRIPE_WEBHOOK_SECRET must be an endpoint signing secret (whsec_...)', 'config');
  return v;
}

const SINGLE_PLAN_SETTINGS = ['STRIPE_PLAN_PRICE_ID', 'PLAN_PRICE_CENTS', 'PLAN_CURRENCY'] as const;

/**
 * Every plan on sale, in order (the first is the default). PLANS if set; otherwise the old single-plan settings as a
 * list of one, key "plan". Keys and price ids are unique; at most 20 plans.
 */
export function readPlans(env: Env = process.env): PlanSetting[] {
  if (!isSet(env, 'PLANS')) {
    return [{
      key: 'plan',
      priceId: priceId(raw(env, 'STRIPE_PLAN_PRICE_ID'), 'STRIPE_PLAN_PRICE_ID'),
      amountCents: wholePositive(raw(env, 'PLAN_PRICE_CENTS'), 'PLAN_PRICE_CENTS'),
      currency: currency(raw(env, 'PLAN_CURRENCY'), 'PLAN_CURRENCY'),
      monthlyCredits: wholeAtLeastZero(raw(env, 'PLAN_MONTHLY_CREDITS'), 'PLAN_MONTHLY_CREDITS'),
      rolloverCapCredits: wholeAtLeastZero(raw(env, 'ROLLOVER_CAP_CREDITS'), 'ROLLOVER_CAP_CREDITS'),
      planEndKeepCredits: isSet(env, 'PLAN_END_KEEP_CREDITS') ? wholeAtLeastZero(raw(env, 'PLAN_END_KEEP_CREDITS'), 'PLAN_END_KEEP_CREDITS') : 0,
    }];
  }
  const both = SINGLE_PLAN_SETTINGS.filter((n) => isSet(env, n));
  if (both.length) throw new PaymentsError(`PLANS is set, and so is ${both.join(', ')}: set the list or the single-plan settings, not both`, 'config');
  let list: unknown;
  try {
    list = JSON.parse(raw(env, 'PLANS'));
  } catch {
    throw new PaymentsError('PLANS must be a JSON list of plans', 'config');
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > 20) throw new PaymentsError('PLANS must be a JSON list of at least one and at most 20 plans', 'config');
  const keys = new Set<string>();
  const prices = new Set<string>();
  return list.map((p, i) => {
    const at = `PLANS[${i}]`;
    if (typeof p !== 'object' || p === null) throw new PaymentsError(`${at} must be an object`, 'config');
    const o = p as Record<string, unknown>;
    if (typeof o.key !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(o.key)) throw new PaymentsError(`${at}.key must be 1 to 40 of a-z, 0-9, _ and -`, 'config');
    if (keys.has(o.key)) throw new PaymentsError(`${at}.key ${o.key} appears twice`, 'config');
    keys.add(o.key);
    const plan: PlanSetting = {
      key: o.key,
      priceId: priceId(o.priceId, `${at}.priceId`),
      amountCents: wholePositive(o.priceCents, `${at}.priceCents`),
      currency: currency(o.currency, `${at}.currency`),
      monthlyCredits: wholeAtLeastZero(o.monthlyCredits, `${at}.monthlyCredits`),
      rolloverCapCredits: wholeAtLeastZero(o.rolloverCapCredits, `${at}.rolloverCapCredits`),
      planEndKeepCredits: wholeAtLeastZero(o.planEndKeepCredits, `${at}.planEndKeepCredits`),
    };
    if (prices.has(plan.priceId)) throw new PaymentsError(`${at}.priceId is used twice`, 'config');
    prices.add(plan.priceId);
    return plan;
  });
}

/** The default plan: the first of readPlans (the only one with the old single-plan settings). */
export function readPlan(env: Env = process.env): PlanSetting {
  return readPlans(env)[0];
}

/** The plan a Stripe price belongs to, or null. */
export function planOfPrice(plans: PlanSetting[], price: string | null): PlanSetting | null {
  return price ? plans.find((p) => p.priceId === price) ?? null : null;
}

/**
 * CREDIT_PACKS: a JSON list, e.g. [{"key":"small","credits":5000,"priceCents":500,"currency":"usd","priceId":"price_..."}].
 * Keys and price ids are unique, and no pack shares the plan's price. An empty list is allowed (no packs on sale).
 */
export function readPacks(env: Env = process.env, plan?: PlanSetting | PlanSetting[]): PackSetting[] {
  let list: unknown;
  try {
    list = JSON.parse(raw(env, 'CREDIT_PACKS'));
  } catch (e) {
    if (e instanceof PaymentsError) throw e;
    throw new PaymentsError('CREDIT_PACKS must be a JSON list of packs', 'config');
  }
  if (!Array.isArray(list) || list.length > 20) throw new PaymentsError('CREDIT_PACKS must be a JSON list of at most 20 packs', 'config');
  const keys = new Set<string>();
  const prices = new Set<string>((plan === undefined ? [] : Array.isArray(plan) ? plan : [plan]).map((p) => p.priceId));
  return list.map((p, i) => {
    const at = `CREDIT_PACKS[${i}]`;
    if (typeof p !== 'object' || p === null) throw new PaymentsError(`${at} must be an object`, 'config');
    const o = p as Record<string, unknown>;
    if (typeof o.key !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(o.key)) throw new PaymentsError(`${at}.key must be 1 to 40 of a-z, 0-9, _ and -`, 'config');
    if (keys.has(o.key)) throw new PaymentsError(`${at}.key ${o.key} appears twice`, 'config');
    keys.add(o.key);
    const pack: PackSetting = {
      key: o.key,
      credits: wholePositive(o.credits, `${at}.credits`),
      priceId: priceId(o.priceId, `${at}.priceId`),
      amountCents: wholePositive(o.priceCents, `${at}.priceCents`),
      currency: currency(o.currency, `${at}.currency`),
    };
    if (prices.has(pack.priceId)) throw new PaymentsError(`${at}.priceId is used twice (or is the plan's price)`, 'config');
    prices.add(pack.priceId);
    return pack;
  });
}

/** CHECKOUT_SUCCESS_URL, CHECKOUT_CANCEL_URL, PORTAL_RETURN_URL: where Stripe's hosted pages send the creator back. */
export function readAddresses(env: Env = process.env): PageAddresses {
  return {
    successUrl: address(env, 'CHECKOUT_SUCCESS_URL'),
    cancelUrl: address(env, 'CHECKOUT_CANCEL_URL'),
    portalReturnUrl: address(env, 'PORTAL_RETURN_URL'),
  };
}
