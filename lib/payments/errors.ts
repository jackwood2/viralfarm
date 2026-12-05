export type PaymentsErrorCode =
  | 'config' // a setting missing or malformed
  | 'not_test_mode' // a Stripe key that is not a test key (DECISIONS-PENDING 92: test mode only for now)
  | 'stripe' // Stripe's API refused or failed a request
  | 'invalid' // a caller's input is wrong
  | 'not_found' // no such creator, or no Stripe customer for them yet
  | 'no_paid_plan' // REQ-MON-13: extra credits are sold only to a creator on a paid plan
  | 'already_subscribed'; // a creator with an active plan is sent to the portal, not to a second subscription

export class PaymentsError extends Error {
  constructor(message: string, readonly code: PaymentsErrorCode, readonly status?: number) {
    super(message);
    this.name = 'PaymentsError';
  }
}

/** A Stripe-Signature check that failed. The receiver answers 400 and does nothing else. */
export class SignatureError extends Error {
  constructor(message: string, readonly reason: 'missing' | 'malformed' | 'no_match' | 'too_old' | 'too_new') {
    super(message);
    this.name = 'SignatureError';
  }
}
