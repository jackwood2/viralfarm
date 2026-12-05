// lib/payments from the web server: Stripe's hosted pages (DECISIONS-PENDING 92) and the receiver of Stripe's notices.
// Test mode only: lib/payments refuses any key that is not sk_test_.
import { StripeClient, type Env } from '@backend/payments';
import { config } from './config';
import { pool, DB_ROLE } from './db';

/** The stand-in Stripe of the repository's tests (tests/helpers/stripe-standin.ts) has this key. */
const STANDIN_KEY = 'sk_test_standin_not_a_real_key';

/**
 * The settings lib/payments reads, with the return addresses defaulting to this app's own pages. Where the creator
 * lands after paying changes nothing by itself (REQ-MON-08): the page waits for the notice.
 */
export function paymentsEnv(): Env {
  const origin = config().appOrigin;
  return {
    ...process.env,
    CHECKOUT_SUCCESS_URL: process.env.CHECKOUT_SUCCESS_URL || `${origin}/credits?returned=paid`,
    CHECKOUT_CANCEL_URL: process.env.CHECKOUT_CANCEL_URL || `${origin}/credits?returned=cancelled`,
    PORTAL_RETURN_URL: process.env.PORTAL_RETURN_URL || `${origin}/credits`,
  };
}

export function stripeClient(): StripeClient {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim() ?? '';
  // Tests only: the repository's stand-in Stripe is reached at a local address, and only with its own fake key, so no
  // setting can point a real key at another server.
  const base = process.env.VF_TEST_STRIPE_API_BASE?.trim();
  if (base && secretKey === STANDIN_KEY && /^http:\/\/127\.0\.0\.1:\d+$/.test(base)) return new StripeClient({ secretKey, apiBase: base });
  return new StripeClient({ secretKey });
}

/**
 * lib/payments' deps for the creator's routes. `dbRole` as lib/payments expects (its README, "Database role"): every
 * statement it runs switches to service_role first (the pool does too: web/server/db.ts).
 */
export function paymentsDeps() {
  return { db: pool(), stripe: stripeClient(), env: paymentsEnv(), dbRole: DB_ROLE };
}

export function webhookDeps() {
  return {
    pool: pool(),
    stripe: stripeClient(),
    env: paymentsEnv(),
    dbRole: DB_ROLE,
    log: (line: string) => console.log(JSON.stringify({ event: 'web.stripe_webhook', line: line.slice(0, 300) })),
  };
}
