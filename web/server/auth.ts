// Helpers for the sign-in routes (app/auth/*): where to send the creator after a step, and what a Supabase Auth error
// says to them. REQ-PROD-41: no answer tells whether an account exists for an email; a wrong password gives one plain
// message; Supabase's own rate limit (repeated attempts) is shown as a plain message too.
import { config } from './config';

/**
 * A path on this app to go to next, decided by parsing, never by looking at how the text starts: the value is resolved
 * against this app's address, must land on this app's origin, and the path and query kept from it must land there
 * AGAIN when a browser resolves them (a Location header, a link): `/.//evil.example` resolves to the path
 * `//evil.example`, which a browser reads as another site, so it is refused. Anything else is "/".
 */
export function safeNext(v: unknown, origin = config().appOrigin): string {
  if (typeof v !== 'string' || v.length > 500) return '/';
  let u: URL;
  try {
    u = new URL(v, `${origin}/`);
  } catch {
    return '/';
  }
  if (u.origin !== origin) return '/';
  const kept = `${u.pathname}${u.search}`;
  try {
    const again = new URL(kept, `${origin}/`);
    if (again.origin !== origin || `${again.pathname}${again.search}` !== kept) return '/';
  } catch {
    return '/';
  }
  return kept;
}

export const callbackUrl = (next: string) => `${config().appOrigin}/auth/callback?next=${encodeURIComponent(next)}`;

export const MESSAGES = {
  wrongPassword: 'The email or password is not right.',
  notConfirmed: 'Please confirm your email address first: follow the link in the email we sent. You can ask for a new one below.',
  slowDown: 'Too many attempts. Please wait a little and try again.',
  checkEmailSignUp: 'Check your email: we sent a link to finish signing up (if you already have an account, sign in instead).',
  checkEmailReset: 'If an account exists for that email, a link to choose a new password is on its way.',
  checkEmailResend: 'If that email is waiting to be confirmed, a new link is on its way.',
  weakPassword: 'Please choose a stronger password: at least 8 characters.',
  badEmail: 'Please enter a valid email address.',
  linkInvalid: 'This link has expired or was already used. Ask for a new one below.',
  general: 'Something went wrong. Please try again.',
} as const;

/** A Supabase Auth error as the creator sees it. */
export function authMessage(e: { code?: string; status?: number; message?: string } | null | undefined): string {
  const code = e?.code ?? '';
  if (e?.status === 429 || code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit') return MESSAGES.slowDown;
  if (code === 'invalid_credentials') return MESSAGES.wrongPassword;
  if (code === 'email_not_confirmed') return MESSAGES.notConfirmed;
  if (code === 'weak_password') return MESSAGES.weakPassword;
  if (code === 'email_address_invalid' || code === 'validation_failed') return MESSAGES.badEmail;
  if (code === 'otp_expired' || code === 'flow_state_expired' || code === 'flow_state_not_found' || code === 'bad_code_verifier') return MESSAGES.linkInvalid;
  return MESSAGES.general;
}

export function emailOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim();
  if (e.length < 3 || e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}

export function passwordOf(v: unknown): string | null {
  if (typeof v !== 'string' || v.length < 8 || v.length > 200) return null;
  return v;
}
