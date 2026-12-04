export type CreditsErrorCode = 'invalid' | 'config' | 'key_reused' | 'not_found' | 'out_of_order';

export class CreditsError extends Error {
  constructor(
    message: string,
    readonly code: CreditsErrorCode,
  ) {
    super(message);
    this.name = 'CreditsError';
  }
}
