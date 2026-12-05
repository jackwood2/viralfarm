// POST /auth/resend {email}: a new link to confirm a sign-up, for an expired one (REQ-PROD-41). Same answer always.
import { assertSameOrigin, BODY, errorResponse, json, readJson } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { callbackUrl, emailOf, MESSAGES } from '@/server/auth';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const b = await readJson(req, BODY.auth);
    const email = emailOf(b.email);
    if (!email) return json({ error: MESSAGES.badEmail }, 400);
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.resend({ type: 'signup', email, options: { emailRedirectTo: callbackUrl('/') } });
    if (error && (error.status === 429 || /rate_limit/.test(error.code ?? ''))) return json({ error: MESSAGES.slowDown }, 429);
    return json({ ok: true, message: MESSAGES.checkEmailResend });
  } catch (e) {
    return errorResponse(e);
  }
}
