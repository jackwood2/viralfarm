// /team/creators/:id/projects/:projectId (REQ-PROD-79 as amended): ONE project's detail, asked for by a person on the
// team: its log lines WITH their content (tool inputs, command text, what the creator was shown), what the creator sent,
// and the conversation's record (the agent's reasoning included). Every visit is recorded (view_project_detail).
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { pool } from '@/server/db';
import { requireTeamPage } from '@/server/team/access';
import { recordAction } from '@/server/team/actions';
import { projectDetail } from '@/server/team/read';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ProjectForTeam({ params }: { params: Promise<{ id: string; projectId: string }> }) {
  const who = await requireTeamPage();
  const { id, projectId } = await params;
  if (!UUID.test(id) || !UUID.test(projectId)) notFound();
  const d = await projectDetail(id.toLowerCase(), projectId.toLowerCase());
  if (!d) notFound();
  await recordAction(pool(), who, 'view_project_detail', { creatorId: id.toLowerCase(), detail: { projectId: d.project.id } });
  return (
    <>
      <p><Link href={`/team/creators/${id}`}>Back to the creator</Link></p>
      <h1>Project {d.project.title ?? 'Untitled'} <span className="muted">{d.project.id}</span></h1>
      <p className="muted">State: {d.project.status}{d.project.deletedAt ? `, deleted ${d.project.deletedAt}` : ''}. This page shows the project&apos;s content; your visit is recorded.</p>
      <h2>What the creator sent</h2>
      <table data-testid="inputs">
        <thead><tr><th>When</th><th>Kind</th><th>Wants</th><th>Screening</th><th>Content</th></tr></thead>
        <tbody>{d.inputs.map((i) => (
          <tr key={i.id}><td>{i.at}</td><td>{i.kind}</td><td>{i.wants ?? ''}</td><td>{i.screening}{i.refusal ? `: ${i.refusal}` : ''}</td><td><pre className="detail">{JSON.stringify(i.payload)}</pre></td></tr>
        ))}</tbody>
      </table>
      <h2>Log lines, with content</h2>
      <table data-testid="project-logs">
        <thead><tr><th>When</th><th>Turn</th><th>What</th><th>Name</th><th>Took (ms)</th><th>Outcome</th><th>Detail</th></tr></thead>
        <tbody>{d.logs.map((l, i) => (
          <tr key={i} data-kind={l.kind}><td>{l.at}</td><td>{l.turnId?.slice(0, 8) ?? ''}</td><td>{l.kind}</td><td>{l.name ?? ''}</td><td>{l.durationMs ?? ''}</td><td>{l.outcome ?? ''}</td><td><pre className="detail">{JSON.stringify(l.detail)}</pre></td></tr>
        ))}</tbody>
      </table>
      <h2>The conversation&apos;s record ({d.record.length} entries)</h2>
      <ol data-testid="record">{d.record.map((e) => <li key={e.seq}><span className="muted">{e.at}</span><pre className="detail">{JSON.stringify(e.entry)}</pre></li>)}</ol>
    </>
  );
}
