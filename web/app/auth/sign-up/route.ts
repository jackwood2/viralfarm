// POST /auth/sign-up {email, password}: a new account through Supabase Auth (REQ-PROD-38). The answer is the same
// whether or not the email already has an account (REQ-PROD-41): Supabase itself answers an existing email with an
// obfuscated user and sends nothing. With email confirmation on (the project's setting), the creator follows the
// emailed link to /auth/callback, which signs them in.
import { assertSameOrigin, BODY, errorResponse, json, readJson } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { authMessage, callbackUrl, emailOf, MESSAGES, passwordOf } from '@/server/auth';
import { ensureCreator } from '@/server/session';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const b = await readJson(req, BODY.auth);
    const email = emailOf(b.email);
    if (!email) return json({ error: MESSAGES.badEmail }, 400);
    const password = passwordOf(b.password);
    if (!password) return json({ error: MESSAGES.weakPassword }, 400);
    const supabase = await supabaseServer();
    const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: callbackUrl('/') } });
    if (error) return json({ error: authMessage(error) }, error.status === 429 ? 429 : 400);
    if (data.session && data.user) {
      // The project confirms emails itself (autoconfirm): signed in at once.
      await ensureCreator(data.user.id);
      return json({ ok: true, signedIn: true, next: '/' });
    }
    return json({ ok: true, signedIn: false, message: MESSAGES.checkEmailSignUp });
  } catch (e) {
    return errorResponse(e);
  }
}
