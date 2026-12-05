'use client';
// "Sign in with Google" through Supabase Auth (REQ-PROD-38). Whether Google is switched on is read from Supabase Auth's
// public settings by the server (external.google) each time the page is shown: while it is off the button says so
// plainly and email sign-in is unaffected; once the owner switches it on (docs/setup/google-sign-in.md) the button works
// with no change of code. The browser's Supabase client keeps the sign-in's PKCE verifier in a cookie, so the server's
// /auth/callback can finish it.
import { useState } from 'react';
import { createBrowserClient } from '@supabase/ssr';

export function GoogleButton({ enabled, supabaseUrl, publishableKey, next }: { enabled: boolean; supabaseUrl: string; publishableKey: string; next: string }) {
  const [error, setError] = useState<string | null>(null);
  if (!enabled) {
    return (
      <div>
        <button type="button" disabled aria-describedby="google-off">Sign in with Google</button>
        <p id="google-off" className="muted">Sign in with Google is not available yet. Please use your email and password.</p>
      </div>
    );
  }
  async function go() {
    setError(null);
    const supabase = createBrowserClient(supabaseUrl, publishableKey);
    const { error: e } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}` },
    });
    if (e) setError('Sign in with Google did not start. Please try again, or use your email and password.');
  }
  return (
    <div>
      <button type="button" onClick={go}>Sign in with Google</button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
