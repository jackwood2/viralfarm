// /team/creators/:id (REQ-PROD-79): one creator in one place, for the team: the balance and every entry on it in order
// (grants, purchases, charges by kind with the provider's cost beside each, expiries, refunds); each project, deleted ones
// marked, with what it spent by kind; every alert about them with what it cost them and whether it is dealt with; the plan
// and payments; and the form to give credits back. The team may see costs; this page is the team's code path only.
import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { COST_KINDS } from '@backend/credits';
import { pool } from '@/server/db';
import { requireTeamPage } from '@/server/team/access';
import { recordAction } from '@/server/team/actions';
import { creatorOverview, exact } from '@/server/team/read';
import { RefundForm } from '@/components/team/RefundForm';
import { TeamActionForm } from '@/components/team/TeamActionForm';
import Link from 'next/link';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const usd = (micro: number | null) => (micro === null ? '' : `$${exact(micro)}`);

export default async function CreatorForTeam({ params }: { params: Promise<{ id: string }> }) {
  const who = await requireTeamPage();
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const v = await creatorOverview(id.toLowerCase());
  if (!v) notFound();
  await recordAction(pool(), who, 'view_creator', { creatorId: v.creator.id });
  const open = v.alerts.filter((a) => !a.resolved);
  const alertLabel = (a: (typeof open)[number]) =>
    `${a.id} ${a.kind} (${a.createdAt.slice(0, 19)})${a.costMicroCredits !== null ? `, cost ${exact(a.costMicroCredits)} credits` : ''}`;
  return (
    <>
      <h1>Creator {v.creator.email ?? v.creator.id}</h1>
      <p className="muted" data-testid="ids">Creator id {v.creator.id} · user id {v.creator.userId} · since {v.creator.createdAt}</p>

      <div className="card" data-testid="balance">
        <h2>Balance</h2>
        <p>
          Balance: <strong>{exact(v.balance.balanceMicroCredits)}</strong> credits (plan credits {exact(v.balance.planMicroCredits)}, bought{' '}
          {exact(v.balance.boughtMicroCredits)}, deficit {exact(v.balance.deficitMicroCredits)}).
        </p>
        <p>
          All work: charged {exact(v.totals.total.microCreditsDeducted)} credits for a provider cost of {usd(v.totals.total.providerCostUsdMicros)}; refunded{' '}
          {exact(v.totals.refundedMicroCredits)} credits.
        </p>
      </div>

      <div className="card" data-testid="account">
        <h2>Account</h2>
        <p>Email {v.creator.emailConfirmedAt ? `confirmed (seen ${v.creator.emailConfirmedAt})` : 'not seen confirmed yet'}.
          {' '}Free allowance: {v.freeAllowance ? `${exact(v.freeAllowance.microCredits)} credits, account number ${v.freeAllowance.seq}, given ${v.freeAllowance.at}` : 'none'}.</p>
        <p data-testid="block-state">
          {v.block.blocked ? 'BLOCKED' : 'Not blocked'}
          {v.block.last ? ` (last: ${v.block.last.action} by ${v.block.last.by} at ${new Date(v.block.last.at).toISOString()}: ${v.block.last.reason})` : ''}
        </p>
        <TeamActionForm
          url="/api/team/block" testId="block-form"
          title={v.block.blocked ? 'Unblock this account' : 'Block this account'}
          label={v.block.blocked ? 'Unblock' : 'Block (stops work in progress; nothing is taken from the balance)'}
          fields={{ creatorId: v.creator.id, action: v.block.blocked ? 'unblock' : 'block' }}
        />
      </div>

      <RefundForm
        creatorId={v.creator.id}
        token={randomUUID()}
        alerts={open.map((a) => ({ id: a.id, label: alertLabel(a), suggested: a.costMicroCredits !== null && a.costMicroCredits > 0 ? exact(a.costMicroCredits) : '' }))}
        projects={v.projects.map((p) => ({ id: p.id, label: `${p.title ?? 'Untitled'}${p.deleted ? ' (deleted)' : ''} ${p.id.slice(0, 8)}` }))}
      />

      {open.length > 0 && (
        <TeamActionForm
          url="/api/team/alert" testId="resolve-alert-form" title="Mark an alert as dealt with, without a refund" label="Mark as dealt with"
          fields={{ creatorId: v.creator.id }} alerts={open.map((a) => ({ id: a.id, label: alertLabel(a) }))}
        />
      )}

      <h2>Alerts about this creator</h2>
      {v.alerts.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <table data-testid="alerts">
          <thead>
            <tr><th>Alert</th><th>Raised</th><th>Kind</th><th>Project</th><th>Cost to the creator (credits)</th><th>Dealt with</th><th>Detail</th></tr>
          </thead>
          <tbody>
            {v.alerts.map((a) => (
              <tr key={a.id} data-alert={a.id}>
                <td>{a.id}</td>
                <td>{a.createdAt}</td>
                <td>{a.kind}</td>
                <td>{a.projectId ?? ''}</td>
                <td>{a.costMicroCredits === null ? '' : exact(a.costMicroCredits)}</td>
                <td data-testid={`alert-${a.id}-dealt`}>
                  {a.resolved
                    ? `Dealt with by ${a.resolved.by} at ${a.resolved.at}${a.resolved.refundEntryId !== null ? `, refund entry ${a.resolved.refundEntryId}` : `, no refund${a.resolved.note ? `: ${a.resolved.note}` : ''}`}`
                    : 'Open'}
                </td>
                <td><pre className="detail">{JSON.stringify(a.detail)}</pre></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Projects</h2>
      {v.projects.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <table data-testid="projects">
          <thead>
            <tr>
              <th>Project</th><th>State</th>
              {COST_KINDS.map((k) => <th key={k}>{k}: credits / provider cost</th>)}
              <th>Total credits / provider cost</th><th>Refunded</th><th>Crashes</th>
            </tr>
          </thead>
          <tbody>
            {v.projects.map((p) => (
              <tr key={p.id} data-project={p.id}>
                <td>{p.title ?? 'Untitled'} <span className="muted">{p.id}</span>{' '}
                  <Link href={`/team/creators/${v.creator.id}/projects/${p.id}`}>Detail, with its content</Link></td>
                <td>{p.deleted ? `Deleted ${p.deleted.at} by ${p.deleted.by}${p.deleted.contentRemovedAt ? ', content removed' : ''}` : p.status}</td>
                {COST_KINDS.map((k) => <td key={k}>{exact(p.byKind[k].microCredits)} / {usd(p.byKind[k].providerCostUsdMicros)}</td>)}
                <td>{exact(p.total.microCredits)} / {usd(p.total.providerCostUsdMicros)}</td>
                <td>{exact(p.refundedMicroCredits)}</td>
                <td>{p.crashes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Log lines of this creator&apos;s projects (latest {v.logs.length}, without content)</h2>
      {v.logs.length === 0 ? <p className="muted">None.</p> : (
        <table data-testid="logs">
          <thead><tr><th>When</th><th>Project</th><th>Turn</th><th>What</th><th>Name</th><th>Took (ms)</th><th>Outcome</th><th>Detail</th></tr></thead>
          <tbody>{v.logs.map((l, i) => (
            <tr key={i} data-kind={l.kind}>
              <td>{l.at}</td><td>{l.projectId?.slice(0, 8) ?? ''}</td><td>{l.turnId?.slice(0, 8) ?? ''}</td><td>{l.kind}</td><td>{l.name ?? ''}</td>
              <td>{l.durationMs ?? ''}</td><td>{l.outcome ?? ''}</td><td><pre className="detail">{JSON.stringify(l.detail)}</pre></td>
            </tr>
          ))}</tbody>
        </table>
      )}

      <h2>Every entry on the balance, in order</h2>
      <table data-testid="entries">
        <thead>
          <tr><th>Entry</th><th>When</th><th>Kind</th><th>Credits</th><th>Provider cost</th><th>Balance after</th><th>Project</th><th>Month</th><th>Refund by, why</th></tr>
        </thead>
        <tbody>
          {v.entries.map((e) => (
            <tr key={e.id} data-entry={e.id} data-kind={e.kind}>
              <td>{e.id}</td>
              <td>{e.at}</td>
              <td>{e.kind}</td>
              <td>{exact(e.microCredits)}</td>
              <td>{usd(e.providerCostUsdMicros)}</td>
              <td>{exact(e.runningMicroCredits)}</td>
              <td>{e.projectId ?? ''}</td>
              <td>{e.billingMonth ?? ''}</td>
              <td>{e.refundBy ? `${e.refundBy}: ${e.refundReason ?? ''}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="card" data-testid="plan">
        <h2>Plan and payments</h2>
        <p>
          Plan: {v.plan.active ? 'active' : 'not active'}
          {v.plan.status ? ` (${v.plan.status})` : ''}
          {v.plan.renewsAt ? `, period ends ${v.plan.renewsAt}` : ''}
          {v.plan.cancelAtPeriodEnd ? ', set to end' : ''}. Stripe customer: {v.plan.customer ? 'yes' : 'none'}.
        </p>
        <h3>Subscriptions</h3>
        {v.plan.subscriptions.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul>
            {v.plan.subscriptions.map((s, i) => (
              <li key={i}>
                {s.status}, made {s.createdAt}
                {s.periodEnd ? `, period ends ${s.periodEnd}` : ''}
                {s.cancelAtPeriodEnd ? ', set to end' : ''}
                {s.canceledAt ? `, cancelled ${s.canceledAt}` : ''}
              </li>
            ))}
          </ul>
        )}
        <h3>Grants from payments</h3>
        {v.plan.grants.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul>{v.plan.grants.map((g, i) => <li key={i}>{g.kind}{g.billingMonth ? ` ${g.billingMonth}` : ''} at {g.at}, entry {g.entryId}</li>)}</ul>
        )}
        <h3>Stripe&apos;s notices about this creator</h3>
        {v.plan.payments.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul>{v.plan.payments.map((p, i) => <li key={i}>{p.at} {p.type}: {p.outcome}</li>)}</ul>
        )}
      </div>
    </>
  );
}
