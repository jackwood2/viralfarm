// Creates, in a Stripe TEST account, the product and prices lib/payments sells, idempotently: run it again and it
// finds what it made before (by product id and by price lookup key) and makes nothing new. Used by
// tools/payments/setup-stripe.ts and tests/payments-stripe-test-mode.spec.ts.
//
// A Stripe price cannot change its amount, so the lookup key carries the amount and currency: a new price setting
// makes a new price, and the old one stays (archive it in Stripe's dashboard if wanted).
import { StripeClient, PaymentsError, type StripeObject } from '../../lib/payments';

export interface SetupInput {
  plan: { amountCents: number; currency: string };
  /** More plans (decision 103, REQ-MON-16): each its own monthly price on the same product, made the same way. */
  extraPlans?: { amountCents: number; currency: string }[];
  packs: { key: string; credits: number; priceCents: number; currency: string }[];
}

export interface SetupResult {
  planPriceId: string;
  /** The extra plans' price ids, in the order asked. */
  extraPlanPriceIds: string[];
  /** CREDIT_PACKS as lib/payments reads it, with each pack's price id. */
  packs: { key: string; credits: number; priceCents: number; currency: string; priceId: string }[];
  /** Objects made by this run (empty on a run that found everything). */
  created: string[];
}

export const PLAN_PRODUCT_ID = 'viralfarm_plan';
export const PACK_PRODUCT_ID = 'viralfarm_credit_pack';

async function product(stripe: StripeClient, id: string, name: string, created: string[]): Promise<void> {
  const p = await stripe.retrieve(`/v1/products/${id}`);
  if (p) return;
  await stripe.request('POST', '/v1/products', { id, name }, { idempotencyKey: `viralfarm-setup-product-${id}` });
  created.push(id);
}

async function price(
  stripe: StripeClient,
  o: { lookupKey: string; product: string; amountCents: number; currency: string; monthly: boolean; nickname: string },
  created: string[],
): Promise<string> {
  const list = await stripe.request('GET', '/v1/prices', { lookup_keys: [o.lookupKey], active: true, limit: 1 });
  const found: StripeObject | undefined = list.data?.[0];
  if (found) {
    const ok = found.unit_amount === o.amountCents && found.currency === o.currency && idOf(found.product) === o.product && (found.recurring?.interval === 'month') === o.monthly;
    if (!ok) throw new PaymentsError(`price with lookup key ${o.lookupKey} exists but does not match (${found.id})`, 'config');
    return found.id;
  }
  const params: Record<string, unknown> = {
    product: o.product, unit_amount: o.amountCents, currency: o.currency, lookup_key: o.lookupKey, nickname: o.nickname,
  };
  if (o.monthly) params.recurring = { interval: 'month', interval_count: 1 };
  const p = await stripe.request('POST', '/v1/prices', params, { idempotencyKey: `viralfarm-setup-price-${o.lookupKey}` });
  created.push(p.id);
  return p.id;
}

const idOf = (v: unknown) => (typeof v === 'string' ? v : (v as { id?: string } | null)?.id);

export async function setupStripe(stripe: StripeClient, input: SetupInput): Promise<SetupResult> {
  const created: string[] = [];
  await product(stripe, PLAN_PRODUCT_ID, 'ViralFarm plan', created);
  const planPriceId = await price(stripe, {
    lookupKey: `viralfarm_plan_monthly_${input.plan.amountCents}_${input.plan.currency}`, product: PLAN_PRODUCT_ID,
    amountCents: input.plan.amountCents, currency: input.plan.currency, monthly: true, nickname: 'ViralFarm monthly plan',
  }, created);
  const extraPlanPriceIds: string[] = [];
  for (const p of input.extraPlans ?? []) {
    extraPlanPriceIds.push(await price(stripe, {
      lookupKey: `viralfarm_plan_monthly_${p.amountCents}_${p.currency}`, product: PLAN_PRODUCT_ID,
      amountCents: p.amountCents, currency: p.currency, monthly: true, nickname: 'ViralFarm monthly plan',
    }, created));
  }
  const packs: SetupResult['packs'] = [];
  if (input.packs.length) await product(stripe, PACK_PRODUCT_ID, 'ViralFarm extra credits', created);
  for (const p of input.packs) {
    const priceId = await price(stripe, {
      lookupKey: `viralfarm_pack_${p.credits}_${p.priceCents}_${p.currency}`, product: PACK_PRODUCT_ID,
      amountCents: p.priceCents, currency: p.currency, monthly: false, nickname: `${p.credits} extra credits`,
    }, created);
    packs.push({ key: p.key, credits: p.credits, priceCents: p.priceCents, currency: p.currency, priceId });
  }
  return { planPriceId, extraPlanPriceIds, packs, created };
}
