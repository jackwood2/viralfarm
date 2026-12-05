'use client';
// The credits page (REQ-PROD-76): the balance, the plan and its renewal date, the plan credits and the bought credits
// with their expiry, what each project spent by kind (in credits only), and the buttons that open Stripe's hosted pages.
// After paying, the creator comes back here; the figures are asked for again every few seconds, so the new balance
// shows once Stripe's notice has arrived, without a reload.
import { useState } from 'react';
import { postJson } from './api';
import { usePoll } from './poll';

export interface CreditsViewData {
  balanceText: string;
  planCreditsText: string;
  deficitText: string | null;
  rolloverCapText: string | null;
  bought: { boughtAt: string; expiresAt: string; leftText: string; boughtText: string }[];
  freeCreditsText: string | null;
  plan: { active: boolean; status: string | null; renewsAt: string | null; cancelAtPeriodEnd: boolean; key: string | null; changesTo: string | null; changesAt: string | null };
  plans: { key: string; price: string; monthlyCreditsText: string }[];
  planPrice: string | null;
  packs: { key: string; creditsText: string; price: string }[];
  paymentsReady: boolean;
  canManage: boolean;
  spending: { id: string; title: string | null; byKind: Record<'model' | 'voice' | 'renderer' | 'screening', string>; totalText: string; returnedText: string }[];
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

export function CreditsPage({ initial, pollMs, returned }: { initial: CreditsViewData; pollMs: number; returned: string | null }) {
  const [v, setV] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  usePoll<CreditsViewData>('/api/credits', pollMs, (b) => setV(b), { stamped: true });

  const [note, setNote] = useState<string | null>(null);

  /** REQ-MON-16: change plan; the answer says what happens and when; credits arrive with Stripe's notice. */
  async function change(plan: string) {
    setBusy(true); setError(null); setNote(null);
    const r = await postJson<{ message?: string; portalUrl?: string }>('/api/payments/change', { plan });
    setBusy(false);
    if (r.ok) { setNote(r.body.message ?? 'Done.'); return; }
    if (r.status === 409 && r.body.portalUrl) { window.location.href = r.body.portalUrl; return; }
    setError(r.body.error ?? 'Something went wrong. Please try again.');
  }

  async function open(url: string, body: Record<string, unknown>) {
    setBusy(true); setError(null);
    const r = await postJson<{ url?: string; portalUrl?: string }>(url, body);
    setBusy(false);
    if (r.ok && r.body.url) { window.location.href = r.body.url; return; }
    // A plan with a payment due: Stripe's portal, where the creator pays it (not a second subscription).
    if (r.status === 409 && r.body.portalUrl) { window.location.href = r.body.portalUrl; return; }
    setError(r.body.error ?? 'Something went wrong. Please try again.');
  }

  return (
    <>
      <h1>Credits and plan</h1>
      {returned === 'paid' && <p className="notice" role="status">Thank you. Your credits appear here as soon as the payment is confirmed to us, usually within a few seconds.</p>}
      {returned === 'cancelled' && <p className="muted">The payment was not made.</p>}
      <div className="card">
        <p>Balance: <strong data-testid="credits-balance">{v.balanceText}</strong> credits</p>
        {v.deficitText && <p className="error">You are {v.deficitText} credits below zero: the next credits you get fill this first.</p>}
      </div>

      <div className="card" data-testid="plan">
        <h2>Your plan</h2>
        {v.plan.active ? (
          <>
            <p>The monthly plan{v.plan.key && v.plans.length > 1 ? ` "${v.plan.key}"` : ''} is active{v.planPrice ? ` (${v.planPrice} a month)` : ''}.</p>
            {v.plan.changesTo && <p data-testid="plan-change-waiting">It changes to the &quot;{v.plan.changesTo}&quot; plan{v.plan.changesAt ? ` on ${day(v.plan.changesAt)}` : ' at the end of the month you have paid for'}. Until then nothing changes.</p>}
            {v.plan.renewsAt && <p data-testid="renews">{v.plan.cancelAtPeriodEnd ? 'It ends on ' : 'It renews on '}{day(v.plan.renewsAt)}.</p>}
          </>
        ) : (
          <p>You have no plan{v.plan.status ? ` (last status: ${v.plan.status})` : ''}.</p>
        )}
        <p>Plan credits: <strong data-testid="plan-credits">{v.planCreditsText}</strong>.
          {v.rolloverCapText ? ` At each renewal, up to ${v.rolloverCapText} unused plan credits carry over; the rest expire.` : ' Unused plan credits expire at the renewal.'}</p>
        {v.freeCreditsText && <p>Free credits: <strong data-testid="free-credits">{v.freeCreditsText}</strong>. They do not expire; they are used after your plan credits and before bought credits.</p>}
        <h3>Bought credits</h3>
        {v.bought.length ? (
          <table data-testid="bought">
            <thead><tr><th>Bought</th><th>Credits</th><th>Left</th><th>Expire</th></tr></thead>
            <tbody>{v.bought.map((b, i) => <tr key={i}><td>{day(b.boughtAt)}</td><td>{b.boughtText}</td><td>{b.leftText}</td><td>{day(b.expiresAt)}</td></tr>)}</tbody>
          </table>
        ) : <p className="muted">None.</p>}
      </div>

      <div className="card" data-testid="pay">
        <h2>Pay</h2>
        {!v.paymentsReady && <p className="muted">Payments are not set up on this server yet.</p>}
        {v.paymentsReady && !v.plan.active && v.plans.length <= 1 && <button type="button" disabled={busy} onClick={() => open('/api/payments/checkout', { kind: 'plan' })}>Subscribe to the plan{v.planPrice ? ` (${v.planPrice} a month)` : ''}</button>}
        {v.paymentsReady && !v.plan.active && v.plans.length > 1 && v.plans.map((p) => (
          <button key={p.key} type="button" disabled={busy} onClick={() => open('/api/payments/checkout', { kind: 'plan', plan: p.key })}>Subscribe to &quot;{p.key}&quot; ({p.price} a month, {p.monthlyCreditsText} credits)</button>
        ))}
        {v.paymentsReady && v.plan.active && v.plans.length > 1 && (
          <div data-testid="change-plan">
            <h3>Change plan</h3>
            <p className="muted">A dearer plan starts at once: it is charged in full and a new month starts today, and its credits are added to yours. A cheaper plan starts at the end of the month you have paid for.</p>
            {v.plans.filter((p) => p.key !== (v.plan.changesTo ?? v.plan.key)).map((p) => (
              <button key={p.key} type="button" disabled={busy} onClick={() => change(p.key)}>
                {p.key === v.plan.key ? `Keep "${p.key}"` : `Change to "${p.key}"`} ({p.price} a month, {p.monthlyCreditsText} credits)
              </button>
            ))}
          </div>
        )}
        {note && <p className="notice" role="status">{note}</p>}
        {v.paymentsReady && v.plan.active && v.packs.map((p) => (
          <button key={p.key} type="button" disabled={busy} onClick={() => open('/api/payments/checkout', { kind: 'pack', pack: p.key })}>Buy {p.creditsText} credits ({p.price})</button>
        ))}
        {v.paymentsReady && !v.plan.active && v.packs.length > 0 && <p className="muted">Extra credits can be bought once you are on the plan.</p>}
        {v.canManage && <p><button type="button" disabled={busy} onClick={() => open('/api/payments/portal', {})}>Manage or cancel the plan</button></p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>

      <div className="card">
        <h2>What each project used</h2>
        {v.spending.length ? (
          <table data-testid="spending">
            <thead><tr><th>Project</th><th>Agent</th><th>Voice</th><th>Rendering</th><th>Checking your messages</th><th>Total</th><th>Returned</th></tr></thead>
            <tbody>{v.spending.map((s) => (
              <tr key={s.id}><td>{s.title || 'Untitled project'}</td><td>{s.byKind.model}</td><td>{s.byKind.voice}</td><td>{s.byKind.renderer}</td><td>{s.byKind.screening}</td><td>{s.totalText}</td><td>{s.returnedText}</td></tr>
            ))}</tbody>
          </table>
        ) : <p className="muted">No projects yet.</p>}
        <p className="muted">In credits.</p>
      </div>
    </>
  );
}
