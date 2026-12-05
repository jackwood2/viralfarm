// /team (REQ-PROD-79): find a creator (by the email they sign in with, their creator id or their user id), and every alert
// not yet dealt with, across all creators, newest first, with what it cost the creator. Every visit is recorded.
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { pool } from '@/server/db';
import { requireTeamPage } from '@/server/team/access';
import { recordAction } from '@/server/team/actions';
import { emailLookupAvailable } from '@/server/team/auth-admin';
import { exact, findCreator, freeAllowanceSummary, openAlerts } from '@/server/team/read';

export const dynamic = 'force-dynamic';

export default async function TeamHome({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const who = await requireTeamPage();
  const q = (await searchParams).find;
  const find = typeof q === 'string' ? q.trim().slice(0, 320) : '';
  let notFoundText: string | null = null;
  if (find) {
    const found = await findCreator(find);
    await recordAction(pool(), who, 'find_creator', { creatorId: found?.creatorId ?? null, detail: { query: find, found: found !== null } });
    if (found) redirect(`/team/creators/${found.creatorId}`);
    notFoundText = `No creator found for "${find}".`;
  }
  const alerts = await openAlerts();
  const free = await freeAllowanceSummary();
  await recordAction(pool(), who, 'open_alerts', { detail: { shown: alerts.length } });
  return (
    <>
      <h1>The team&apos;s page</h1>
      <form method="get" action="/team" className="card" aria-label="Find a creator">
        <label>Find a creator: their email, creator id or user id <input type="text" name="find" defaultValue={find} required /></label>
        {!emailLookupAvailable() && <p className="muted">Finding by email needs the Supabase secret key on this server; ids work without it.</p>}
        <button type="submit">Find</button>
        {notFoundText && <p className="error" role="alert">{notFoundText}</p>}
      </form>

      <div className="card" data-testid="free-allowance">
        <h2>Free allowance (REQ-MON-15)</h2>
        <p>Given to {free.given.length} account{free.given.length === 1 ? '' : 's'}{free.allowed === null ? '' : ` of the first ${free.allowed} allowed`}.</p>
        {free.given.length > 0 && (
          <ol>{free.given.map((g) => <li key={g.seq}><Link href={`/team/creators/${g.creatorId}`}>{g.creatorId}</Link>: {exact(g.microCredits)} credits, {g.at}</li>)}</ol>
        )}
      </div>

      <h2>Open alerts, newest first</h2>
      {alerts.length === 0 ? <p className="muted">None.</p> : (
        <table data-testid="open-alerts">
          <thead><tr><th>Alert</th><th>Raised</th><th>Kind</th><th>Creator</th><th>Cost to the creator (credits)</th><th>Detail</th></tr></thead>
          <tbody>{alerts.map((a) => (
            <tr key={a.id} data-alert={a.id}>
              <td>{a.id}</td>
              <td>{new Date(a.createdAt).toISOString()}</td>
              <td>{a.kind}</td>
              <td>{a.creatorId ? <Link href={`/team/creators/${a.creatorId}`}>{a.creatorId}</Link> : <span className="muted">none named</span>}</td>
              <td>{a.costMicroCredits === null ? '' : exact(a.costMicroCredits)}</td>
              <td><pre className="detail">{JSON.stringify(a.detail)}</pre></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </>
  );
}
