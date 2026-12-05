export type PaymentsErrorCode =
  | 'config' // a setting missing or malformed
  | 'not_test_mode' // a Stripe key that is not a test key (DECISIONS-PENDING 92: test mode only for now)
  | 'stripe' // Stripe's API refused or failed a request
  | 'invalid' // a caller's input is wrong
  | 'not_found' // no such creator, or no Stripe customer for them yet
  | 'no_paid_plan' // REQ-MON-13: extra credits are sold only to a creator on a paid plan
  | 'already_subscribed' // a creator with an active plan (or a plan page just paid) is not given a second subscription
  | 'plan_needs_payment' // a creator whose plan is overdue is sent to the portal to pay it (PlanNeedsPaymentError)
  | 'busy' // another payment request of the creator is still talking to Stripe: try again in a moment (claim.ts)
  | 'rate_limited'; // the creator opened too many payment pages in the current window (claim.ts, CheckoutLimitError)

export class PaymentsError extends Error {
  constructor(message: string, readonly code: PaymentsErrorCode, readonly status?: number) {
    super(message);
    this.name = 'PaymentsError';
  }
}

/**
 * A creator asked for the plan's page while their subscription is overdue (past_due, unpaid), waiting for its first
 * payment (incomplete) or paused: a new subscription would charge them twice once the old one is paid. They are sent to
 * Stripe's hosted portal instead (update the card, pay the open invoice): `portalUrl`.
 */
export class PlanNeedsPaymentError extends PaymentsError {
  constructor(readonly portalUrl: string, readonly subscriptionStatus: string) {
    super(`this creator's plan is ${subscriptionStatus}: pay it in the portal rather than opening a second subscription`, 'plan_needs_payment');
    this.name = 'PlanNeedsPaymentError';
  }
}

/** A Stripe-Signature check that failed. The receiver answers 400 and does nothing else. */
export class SignatureError extends Error {
  constructor(message: string, readonly reason: 'missing' | 'malformed' | 'no_match' | 'too_old' | 'too_new') {
    super(message);
    this.name = 'SignatureError';
  }
}
