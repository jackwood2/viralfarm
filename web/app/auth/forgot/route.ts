// POST /auth/forgot {email}: asks Supabase Auth to email a link to choose a new password (REQ-PROD-41). The same answer
// whether or not an account exists.
import { assertSameOrigin, BODY, errorResponse, json, readJson } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { authMessage, callbackUrl, emailOf, MESSAGES } from '@/server/auth';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const b = await readJson(req, BODY.auth);
    const email = emailOf(b.email);
    if (!email) return json({ error: MESSAGES.badEmail }, 400);
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: callbackUrl('/reset-password') });
    if (error && (error.status === 429 || /rate_limit/.test(error.code ?? ''))) return json({ error: MESSAGES.slowDown }, 429);
    // Any other refusal is not shown either: it could tell whether the email has an account.
    if (error) console.log(JSON.stringify({ event: 'web.auth_forgot_refused', code: error.code ?? null, status: error.status ?? null }));
    return json({ ok: true, message: MESSAGES.checkEmailReset });
  } catch (e) {
    return errorResponse(e);
  }
}
