/** `out_of_order` is no longer thrown by rollover (a late turn is applied as of the month's end); kept for callers. */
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
