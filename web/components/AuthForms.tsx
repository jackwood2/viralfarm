'use client';
// The sign-in, sign-up, forgot-password and reset-password forms (REQ-PROD-38, 41). Each posts to a route under /auth/,
// which talks to Supabase Auth on the server; no password is kept anywhere by our code.
import { useState, type FormEvent } from 'react';
import { postJson } from './api';

function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  return { busy, setBusy, error, setError, notice, setNotice };
}

export function SignInForm({ next }: { next: string }) {
  const s = useSubmit();
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    s.setBusy(true); s.setError(null); s.setNotice(null);
    const r = await postJson<{ next?: string; code?: string }>('/auth/sign-in', { email: f.get('email'), password: f.get('password'), next });
    s.setBusy(false);
    if (r.ok) { window.location.href = r.body.next ?? '/'; return; }
    s.setError(r.body.error ?? 'Something went wrong. Please try again.');
    setUnconfirmed(r.body.code === 'not_confirmed' ? String(f.get('email')) : null);
  }
  async function resend() {
    if (!unconfirmed) return;
    const r = await postJson('/auth/resend', { email: unconfirmed });
    s.setNotice(r.body.message ?? r.body.error ?? null);
  }
  return (
    <form onSubmit={onSubmit} aria-label="Sign in with email">
      <label>Email <input name="email" type="email" autoComplete="email" required /></label>
      <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
      <button type="submit" disabled={s.busy}>Sign in</button>
      {s.error && <p className="error" role="alert">{s.error}</p>}
      {unconfirmed && <button type="button" onClick={resend}>Send a new confirmation link</button>}
      {s.notice && <p className="notice">{s.notice}</p>}
    </form>
  );
}

export function SignUpForm() {
  const s = useSubmit();
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    s.setBusy(true); s.setError(null); s.setNotice(null);
    const r = await postJson<{ signedIn?: boolean; next?: string }>('/auth/sign-up', { email: f.get('email'), password: f.get('password') });
    s.setBusy(false);
    if (r.ok && r.body.signedIn) { window.location.href = r.body.next ?? '/'; return; }
    if (r.ok) { s.setNotice(r.body.message ?? null); return; }
    s.setError(r.body.error ?? 'Something went wrong. Please try again.');
  }
  return (
    <form onSubmit={onSubmit} aria-label="Sign up with email">
      <label>Email <input name="email" type="email" autoComplete="email" required /></label>
      <label>Password (at least 8 characters) <input name="password" type="password" autoComplete="new-password" minLength={8} required /></label>
      <button type="submit" disabled={s.busy}>Create account</button>
      {s.error && <p className="error" role="alert">{s.error}</p>}
      {s.notice && <p className="notice" role="status">{s.notice}</p>}
    </form>
  );
}

export function ForgotForm() {
  const s = useSubmit();
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    s.setBusy(true); s.setError(null); s.setNotice(null);
    const r = await postJson('/auth/forgot', { email: f.get('email') });
    s.setBusy(false);
    if (r.ok) s.setNotice(r.body.message ?? null);
    else s.setError(r.body.error ?? 'Something went wrong. Please try again.');
  }
  return (
    <form onSubmit={onSubmit} aria-label="Ask for a reset link">
      <label>Email <input name="email" type="email" autoComplete="email" required /></label>
      <button type="submit" disabled={s.busy}>Email me a link</button>
      {s.error && <p className="error" role="alert">{s.error}</p>}
      {s.notice && <p className="notice" role="status">{s.notice}</p>}
    </form>
  );
}

export function ResendConfirmationForm() {
  const s = useSubmit();
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const r = await postJson('/auth/resend', { email: f.get('email') });
    if (r.ok) s.setNotice(r.body.message ?? null);
    else s.setError(r.body.error ?? 'Something went wrong. Please try again.');
  }
  return (
    <form onSubmit={onSubmit} aria-label="Ask for a new confirmation link">
      <label>Email <input name="email" type="email" autoComplete="email" required /></label>
      <button type="submit">Send a new confirmation link</button>
      {s.error && <p className="error" role="alert">{s.error}</p>}
      {s.notice && <p className="notice" role="status">{s.notice}</p>}
    </form>
  );
}

export function ResetForm() {
  const s = useSubmit();
  const [expired, setExpired] = useState(false);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    s.setBusy(true); s.setError(null);
    const r = await postJson<{ next?: string; code?: string }>('/auth/reset', { password: f.get('password') });
    s.setBusy(false);
    if (r.ok) { window.location.href = r.body.next ?? '/'; return; }
    s.setError(r.body.error ?? 'Something went wrong. Please try again.');
    setExpired(r.body.code === 'link_invalid');
  }
  return (
    <>
      <form onSubmit={onSubmit} aria-label="Choose a new password">
        <label>New password (at least 8 characters) <input name="password" type="password" autoComplete="new-password" minLength={8} required /></label>
        <button type="submit" disabled={s.busy}>Save the new password</button>
        {s.error && <p className="error" role="alert">{s.error}</p>}
      </form>
      {expired && <ForgotForm />}
    </>
  );
}
