// POST /auth/signout: ends the session (Supabase Auth) and clears its cookies; then the sign-in page.
import { NextResponse } from 'next/server';
import { assertSameOrigin, errorResponse } from '@/server/http';
import { supabaseServer } from '@/server/supabase';
import { config } from '@/server/config';

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    const supabase = await supabaseServer();
    await supabase.auth.signOut();
    return NextResponse.redirect(new URL('/sign-in', config().appOrigin), 303);
  } catch (e) {
    return errorResponse(e);
  }
}
