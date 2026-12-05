// POST /auth/reset {password}: sets a new password for the creator signed in by a reset link (REQ-PROD-41). Without
// that session the link has expired or was used: the creator is told so and asked to request a new one.
import { assertSameOrigin, BODY, errorResponse, json, readJson } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { authMessage, MESSAGES, passwordOf } from '@/server/auth';
import { signedInUser } from '@/server/session';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const b = await readJson(req, BODY.auth);
    const password = passwordOf(b.password);
    if (!password) return json({ error: MESSAGES.weakPassword }, 400);
    if (!(await signedInUser())) return json({ error: MESSAGES.linkInvalid, code: 'link_invalid' }, 401);
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.updateUser({ password });
    if (error) return json({ error: authMessage(error) }, error.status === 429 ? 429 : 400);
    return json({ ok: true, next: '/' });
  } catch (e) {
    return errorResponse(e);
  }
}
