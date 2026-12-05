// POST /auth/sign-in {email, password, next?}: email and password through Supabase Auth (REQ-PROD-38). No password is
// checked or stored by our code; Supabase answers, and the session goes into cookies.
import { NextResponse } from 'next/server';
import { assertSameOrigin, BODY, errorResponse, json, readJson } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { authMessage, emailOf, MESSAGES, safeNext } from '@/server/auth';
import { ensureCreator } from '@/server/session';
import { config } from '@/server/config';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const b = await readJson(req, BODY.auth);
    const email = emailOf(b.email);
    const password = typeof b.password === 'string' && b.password.length <= 200 ? b.password : null;
    if (!email || !password) return json({ error: MESSAGES.wrongPassword }, 400);
    const supabase = await supabaseServer();
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error || !data.user) return json({ error: authMessage(error), code: error?.code === 'email_not_confirmed' ? 'not_confirmed' : undefined }, error?.status === 429 ? 429 : 400);
    await ensureCreator(data.user.id); // REQ-TECH-92: the account row, made once
    return json({ ok: true, next: safeNext(b.next) });
  } catch (e) {
    return errorResponse(e);
  }
}

export function GET(): Response {
  return NextResponse.redirect(new URL('/sign-in', config().appOrigin), 303);
}
