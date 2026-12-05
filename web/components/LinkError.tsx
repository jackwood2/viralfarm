'use client';
// What an expired or already-used emailed link leads to (REQ-PROD-41): a plain message and a way to ask for a new one.
// Supabase may put the error in the address's fragment, which only the browser sees: it is read here too.
import { useEffect, useState } from 'react';
import { ForgotForm, ResendConfirmationForm } from './AuthForms';

const EXPIRED = new Set(['otp_expired', 'flow_state_expired', 'flow_state_not_found', 'bad_code_verifier', 'link_invalid', 'access_denied']);

export function LinkError({ code, forWhat }: { code: string | null; forWhat: string | null }) {
  const [c, setC] = useState(code);
  useEffect(() => {
    if (c) return;
    const h = new URLSearchParams(window.location.hash.slice(1));
    setC(h.get('error_code') ?? h.get('error') ?? 'link_invalid');
  }, [c]);
  const expired = !c || EXPIRED.has(c);
  return (
    <div className="card">
      <p className="error" role="alert">
        {expired ? 'This link has expired or was already used.' : 'This link did not work.'} Ask for a new one below.
      </p>
      {forWhat === 'reset' ? (
        <>
          <h2>A new link to reset your password</h2>
          <ForgotForm />
        </>
      ) : (
        <>
          <h2>A new link to confirm your email</h2>
          <ResendConfirmationForm />
          <h2>Or a link to reset your password</h2>
          <ForgotForm />
        </>
      )}
    </div>
  );
}
