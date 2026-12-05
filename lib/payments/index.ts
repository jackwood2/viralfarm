// Payments through Stripe, test mode only for now (DECISIONS-PENDING 92). See README.md here and
// supabase/migrations/20261205020000_payments.sql.
export { PaymentsError, PlanNeedsPaymentError, SignatureError, type PaymentsErrorCode } from './errors';
export {
  readSecretKey, readWebhookSecret, readPlan, readPlans, planOfPrice, readPacks, readAddresses, assertTestKey,
  type Env, type PlanSetting, type PackSetting, type PageAddresses,
} from './config';
export { StripeClient, StripeApiError, STRIPE_API_VERSION, formEncode, type StripeClientOptions, type StripeObject, type Params } from './stripe';
export { verifyStripeSignature, signStripePayload, DEFAULT_TOLERANCE_SECONDS, type VerifyOptions } from './signature';
export { ensureCustomer, customerOf, startPlanCheckout, startPackCheckout, startPortal, type PaymentsDeps, type HostedPage } from './checkout';
export { createStripeWebhookHandler, handleStripeEvent, parseEvent, type WebhookDeps, type StripeEvent, type HandleResult, type Outcome } from './webhook';
export { changePlan, type PlanChangeResult, type PlanChangeKind } from './change';
export { planFor, hasActivePlan, ACTIVE_STATUSES, LIVE_STATUSES, NEEDS_PAYMENT_STATUSES, type CreatorPlan, type ReadOptions } from './plan';
export { DUPLICATE_MARKER } from './subscriptions';
export {
  ClaimBusyError, CheckoutLimitError, readCheckoutLimit, claimCreator, releaseClaim, CLAIM_HOLD_SECONDS, STRIPE_WORK_MS,
  CHECKOUT_WAIT_MS, NOTICE_WAIT_MS, type CheckoutLimit,
} from './claim';
