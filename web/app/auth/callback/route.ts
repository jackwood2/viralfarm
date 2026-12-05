// GET /auth/callback: where Supabase Auth sends the creator back, from an emailed link (sign-up confirmation, password
// reset) or from Google. Supabase's server-side flow (PKCE) brings `code`, exchanged here for a session in cookies; a
// link built from a token hash (Supabase's documented /auth/confirm form) brings `token_hash` and `type`, verified here.
// An expired or used link brings an error (in the query; in the fragment, the error page reads it): the creator is
// told plainly and offered a new link (REQ-PROD-41). On success the creator account is made if new (REQ-TECH-92).
import type { EmailOtpType } from '@supabase/supabase-js';
import { NextResponse, type NextRequest } from 'next/server';
import { supabaseServer } from '@/server/supabase';
import { safeNext } from '@/server/auth';
import { ensureCreator } from '@/server/session';
import { config } from '@/server/config';
import { noteEmailConfirmed } from '@backend/credits';
import { pool } from '@/server/db';

const OTP_TYPES = new Set(['signup', 'recovery', 'email', 'invite', 'magiclink', 'email_change']);

export async function GET(request: NextRequest): Promise<Response> {
  const q = request.nextUrl.searchParams;
  const origin = config().appOrigin;
  const next = safeNext(q.get('next') ?? '/');
  const fail = (code: string) => NextResponse.redirect(new URL(`/auth/error?code=${encodeURIComponent(code)}&for=${q.get('type') === 'recovery' || next === '/reset-password' ? 'reset' : 'sign-in'}`, origin), 303);

  const errorCode = q.get('error_code') ?? q.get('error');
  if (errorCode) return fail(errorCode);
  try {
    const supabase = await supabaseServer();
    const code = q.get('code');
    const tokenHash = q.get('token_hash');
    const type = q.get('type');
    let userId: string | null = null;
    let confirmedAt: string | null = null;
    if (code) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      if (error || !data.user) return fail(error?.code ?? 'link_invalid');
      userId = data.user.id;
      confirmedAt = data.user.email_confirmed_at ?? null;
    } else if (tokenHash && type && OTP_TYPES.has(type)) {
      const { data, error } = await supabase.auth.verifyOtp({ type: type as EmailOtpType, token_hash: tokenHash });
      if (error || !data.user) return fail(error?.code ?? 'link_invalid');
      userId = data.user.id;
      confirmedAt = data.user.email_confirmed_at ?? null;
    } else {
      // Nothing in the query: an error may be in the fragment, which only the browser sees.
      return NextResponse.redirect(new URL('/auth/error', origin), 303);
    }
    const creatorId = await ensureCreator(userId);
    // REQ-PROD-38 (decision 115), REQ-MON-15: the account first seen confirmed (Auth's own record of the user who just
    // signed in): recorded, and the free allowance given if it is among the first accounts. A failure here does not stop
    // the sign-in: the next guarded request records it (web/server/guard.ts).
    if (confirmedAt) await noteEmailConfirmed(pool(), { creatorId, confirmedAt: new Date(confirmedAt) }).catch(() => {});
    const to = new URL(type === 'recovery' ? '/reset-password' : next, origin);
    return NextResponse.redirect(to.origin === origin ? to : new URL('/', origin), 303);
  } catch {
    return fail('link_invalid');
  }
}
