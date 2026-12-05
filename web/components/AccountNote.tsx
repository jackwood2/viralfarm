'use client';
// REQ-PROD-38 (decision 115) and REQ-PROD-79 (decision 121): the plain note every signed-in page shows when the
// creator's email is not yet confirmed (with the way to send the confirmation again), or when the team has blocked the
// account. Reading stays allowed; the routes that start, continue, re-make or buy refuse (web/server/guard.ts).
import { useState } from 'react';
import { postJson } from './api';

export function AccountNote({ confirmed, blocked, email }: { confirmed: boolean; blocked: boolean; email: string | null }) {
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (blocked) {
    return (
      <p className="error" role="alert" data-testid="account-blocked">
        Your account has been paused by our team, so new work and payments are stopped. You can still see your projects and your balance. Please contact us.
      </p>
    );
  }
  if (confirmed) return null;
  async function resend() {
    setBusy(true);
    const r = await postJson<{ message?: string }>('/auth/resend', { email });
    setBusy(false);
    setSent(r.body.message ?? r.body.error ?? 'Please try again in a moment.');
  }
  return (
    <div className="notice" role="status" data-testid="account-unconfirmed">
      <p>Please confirm your email address before starting any work: follow the link in the email we sent you.</p>
      {email && <button type="button" disabled={busy} onClick={resend}>Send the link again</button>}
      {sent && <p>{sent}</p>}
    </div>
  );
}
