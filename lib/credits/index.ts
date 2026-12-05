// The credit balance (v1.4-proposed: REQ-PROD-57 to 64, REQ-MON-12 to 14, REQ-TECH-77). See README.md
// here and supabase/migrations/20261204060000_credits.sql. Independent of lib/ledger's reservations.
export { CreditsError, type CreditsErrorCode } from './errors';
export { readSetting, settleMinutes, type Env, type SettingName } from './config';
export { MICRO_CREDITS_PER_CREDIT, creditsForCost, microCreditsOf, formatCredits } from './money';
export {
  balance,
  canSpend,
  charge,
  chargeUpfront,
  returnCharge,
  swapVoiceCharge,
  grantPlanCredits,
  purchaseCredits,
  refund,
  rollover,
  startBillingMonth,
  endPlan,
  expirePurchases,
  expireDuePurchases,
  balanceParts,
  grantFreeAllowance,
  noteEmailConfirmed,
  freeAllowanceGrants,
  freeAllowanceAccounts,
  grantPlanChange,
  type FreeAllowanceResult,
  type BillingMonthResult,
  type PlanEndResult,
  type BalanceParts,
  type EntryKind,
  type AfterKind,
  type UpfrontKind,
  type CreditEntry,
  type Written,
  type Options,
  type ChargeInput,
  type UpfrontInput,
  type UpfrontResult,
  type SwapResult,
  type PurchaseResult,
  type RolloverResult,
} from './credits';
export { projectReport, creatorReport, COST_KINDS, type CostKind, type CostLine, type CostReport } from './report';
export {
  CreditsCharger, modelCall, unsettledModelCalls, raiseOpenModelCalls, settleOpenModelCalls, settleModelCallByHand, chargePendingCalls, chargePendingModelCalls,
  type SettledFromSeen, type CreditsChargerOptions, type ModelCallRecord, type ModelCallOutcome, type OpenCallAlert,
} from './charger';
export { derive as deriveBuckets, type Lot as PurchaseLot } from './buckets';
export { atomically, RC, type AtomicallyOptions } from './db';
