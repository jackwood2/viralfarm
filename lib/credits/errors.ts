/**
 * `out_of_order`: `grantPlanCredits` of a month whose predecessor was granted and not turned, or `rollover` of a month
 * after a later month was granted (the old order, which trims the new grant). Months are started with startBillingMonth.
 */
export type CreditsErrorCode = 'invalid' | 'config' | 'key_reused' | 'not_found' | 'out_of_order' | 'already_settled';

export class CreditsError extends Error {
  constructor(
    message: string,
    readonly code: CreditsErrorCode,
  ) {
    super(message);
    this.name = 'CreditsError';
  }
}
