'use client';
// The team's small forms (REQ-PROD-79 as amended): block or unblock an account with a reason, and mark an alert as dealt
// with without a refund, with a reason. Each posts to its team route, then reloads the page's data.
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { postJson } from '../api';

export function TeamActionForm(props: {
  url: string;
  label: string;
  title: string;
  fields: Record<string, unknown>;
  alerts?: { id: number; label: string }[];
  testId: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const f = new FormData(el);
    setBusy(true); setNote(null); setError(null);
    const body: Record<string, unknown> = { ...props.fields, reason: f.get('reason') };
    if (props.alerts) body.alertId = f.get('alertId');
    const r = await postJson<{ message?: string }>(props.url, body);
    setBusy(false);
    if (r.ok) { setNote(r.body.message ?? 'Done.'); el.reset(); router.refresh(); } else setError(r.body.error ?? 'Something went wrong.');
  }

  return (
    <form onSubmit={submit} className="card" aria-label={props.title} data-testid={props.testId}>
      <h3>{props.title}</h3>
      {props.alerts && (
        <label>Alert
          <select name="alertId" required defaultValue="">
            <option value="" disabled>Choose an open alert</option>
            {props.alerts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
      )}
      <label>Reason <input type="text" name="reason" required minLength={3} maxLength={2000} /></label>
      <button type="submit" disabled={busy}>{props.label}</button>
      {note && <p className="notice" role="status">{note}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
