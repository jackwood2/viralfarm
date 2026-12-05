'use client';
// The team's refund form (REQ-PROD-79): credits, a reason, and optionally the alert it deals with and the project it is
// for. Posts to /api/team/refund (the team's route), then reloads the page's data. The token is made by the server when
// the page is drawn: the same form sent twice gives one refund.
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { postJson } from '../api';

export function RefundForm(props: {
  creatorId: string;
  token: string;
  alerts: { id: number; label: string; suggested: string }[];
  projects: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [credits, setCredits] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const f = new FormData(el);
    setBusy(true);
    setNote(null);
    setError(null);
    const r = await postJson<{ message?: string }>('/api/team/refund', {
      creatorId: props.creatorId, token: props.token, credits: f.get('credits'), reason: f.get('reason'),
      alertId: f.get('alertId') || null, projectId: f.get('projectId') || null,
    });
    setBusy(false);
    if (r.ok) {
      setNote(r.body.message ?? 'Given.');
      // Emptied, so a second click gives nothing; the page's data (and a new token) come back with the refresh.
      setCredits('');
      el.reset();
      router.refresh();
    } else setError(r.body.error ?? 'Something went wrong.');
  }

  function pickAlert(value: string) {
    const a = props.alerts.find((x) => String(x.id) === value);
    if (a?.suggested) setCredits(a.suggested);
  }

  return (
    <form onSubmit={submit} className="card" aria-label="Give credits back" data-token={props.token}>
      <h2>Give credits back</h2>
      <label>For the alert (it is then marked dealt with, by you)
        <select name="alertId" defaultValue="" onChange={(e) => pickAlert(e.target.value)}>
          <option value="">No alert</option>
          {props.alerts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
        </select>
      </label>
      <label>For the project
        <select name="projectId" defaultValue="">
          <option value="">No one project</option>
          {props.projects.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </label>
      <label>Credits <input type="text" name="credits" required value={credits} onChange={(e) => setCredits(e.target.value)} inputMode="decimal" /></label>
      <label>Reason <input type="text" name="reason" required minLength={3} maxLength={2000} /></label>
      <button type="submit" disabled={busy}>Give the credits back</button>
      {note && <p className="notice" role="status">{note}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
