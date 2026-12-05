// Sets up the Stripe TEST account for lib/payments: the plan's product and monthly price, and one price per credit
// pack, idempotently (tools/payments/stripe-setup.ts). Prints the settings to copy (STRIPE_PLAN_PRICE_ID and
// CREDIT_PACKS with price ids). Never prints the key.
//
//   node --import tsx tools/payments/setup-stripe.ts
//
// Reads, from the environment: PLAN_PRICE_CENTS, PLAN_CURRENCY, and CREDIT_PACKS as a JSON list of
// {"key","credits","priceCents","currency"} (a priceId, if present, is ignored). STRIPE_SECRET_KEY is taken from the
// environment, else from the `.env` file in the current folder (that one line only); it must be a TEST key (sk_test_):
// the script refuses any other.
import { existsSync, readFileSync } from 'node:fs';
import { StripeClient, readSecretKey, PaymentsError } from '../../lib/payments';
import { setupStripe } from './stripe-setup';

function keyFromDotEnv(): string | undefined {
  if (!existsSync('.env')) return undefined;
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?STRIPE_SECRET_KEY\s*=\s*(.*)\s*$/.exec(line);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return undefined;
}

function need(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new PaymentsError(`${name} is not set`, 'config');
  return v.trim();
}

async function main(): Promise<void> {
  const secretKey = readSecretKey({ STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || keyFromDotEnv() });
  const cents = Number(need('PLAN_PRICE_CENTS'));
  const currency = need('PLAN_CURRENCY');
  if (!Number.isSafeInteger(cents) || cents < 1 || !/^[a-z]{3}$/.test(currency)) throw new PaymentsError('PLAN_PRICE_CENTS or PLAN_CURRENCY malformed', 'config');
  const packs = JSON.parse(process.env.CREDIT_PACKS?.trim() || '[]');
  if (!Array.isArray(packs)) throw new PaymentsError('CREDIT_PACKS must be a JSON list', 'config');
  for (const p of packs) {
    if (typeof p?.key !== 'string' || !Number.isSafeInteger(p.credits) || p.credits < 1 || !Number.isSafeInteger(p.priceCents) || p.priceCents < 1 || !/^[a-z]{3}$/.test(p.currency)) {
      throw new PaymentsError('each CREDIT_PACKS entry needs key, credits, priceCents, currency', 'config');
    }
  }
  const r = await setupStripe(new StripeClient({ secretKey }), {
    plan: { amountCents: cents, currency },
    packs: packs.map((p: { key: string; credits: number; priceCents: number; currency: string }) => ({ key: p.key, credits: p.credits, priceCents: p.priceCents, currency: p.currency })),
  });
  process.stdout.write(`# Stripe test mode: ${r.created.length ? `created ${r.created.join(', ')}` : 'everything already existed'}\n`);
  process.stdout.write(`STRIPE_PLAN_PRICE_ID=${r.planPriceId}\n`);
  process.stdout.write(`CREDIT_PACKS='${JSON.stringify(r.packs)}'\n`);
}

main().catch((e) => {
  process.stderr.write(`setup-stripe: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}\n`);
  process.exit(1);
});
