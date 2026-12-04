// What the page shows that lib/projects has no function for yet, read straight from its tables (read-only): the
// project list, the conversation as the customer sees it, the stored code versions, one stored file of a project.
// Each is a stop-gap, named in tools/studio/README.md ("What lib/projects lacks"). Nothing here writes.
import type pg from 'pg';

export interface ProjectListItem { id: string; title: string | null; status: string; createdAt: string }

export async function listProjects(pool: pg.Pool, creatorId: string): Promise<ProjectListItem[]> {
  const { rows } = await pool.query(`select id, title, status, created_at from public.projects where creator_id = $1 order by created_at desc`, [creatorId]);
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, createdAt: r.created_at.toISOString() }));
}

/** One line of the conversation, as the customer sees it: no cost, no internal reason. */
export type ConversationItem =
  | { from: 'you'; at: string; inputId: string; kind: 'idea' | 'answer' | 'notes' | 'resume'; wants: 'video' | 'intermediate' | null;
      text: string | null; referenceIds: string[]; marks: unknown[]; screening: string; refusal: string | null }
  | { from: 'agent'; at: string; turnId: string; outcome: string; text: string | null; title: string | null; markdown: string | null;
      summary: string | null; video: { fileId: string; live: boolean } | null };

export async function conversation(pool: pg.Pool, projectId: string, creatorId: string): Promise<ConversationItem[]> {
  const inputs = (await pool.query(
    `select id, kind, wants, payload, screening, refusal_reason, created_at from public.project_inputs
      where project_id = $1 and creator_id = $2 order by created_at`,
    [projectId, creatorId],
  )).rows;
  const turns = (await pool.query(
    `select t.id, t.outcome, t.outcome_detail, t.ended_at, f.id as file_id, f.deleted_at as file_deleted
       from public.project_turns t
       left join public.project_files f on f.turn_id = t.id and f.kind = 'video'
      where t.project_id = $1 and t.creator_id = $2 and t.ended_at is not null order by t.ended_at`,
    [projectId, creatorId],
  )).rows;
  const items: ConversationItem[] = [];
  for (const i of inputs) {
    const p = i.payload ?? {};
    items.push({
      from: 'you', at: i.created_at.toISOString(), inputId: i.id, kind: i.kind, wants: i.wants,
      text: typeof p.text === 'string' ? p.text : null,
      referenceIds: Array.isArray(p.referenceIds) ? p.referenceIds : [],
      marks: Array.isArray(p.frameMarks) ? p.frameMarks : [],
      screening: i.screening, refusal: i.refusal_reason,
    });
  }
  for (const t of turns) {
    const d = t.outcome_detail ?? {};
    const text =
      t.outcome === 'question' ? d.text
      : t.outcome === 'failed' || t.outcome === 'crashed' ? d.message ?? null
      : t.outcome === 'out_of_credits' ? 'Your credit balance ran out, so the work is paused and saved.'
      : null;
    items.push({
      from: 'agent', at: t.ended_at.toISOString(), turnId: t.id, outcome: t.outcome,
      text: text ?? null, title: d.title ?? null, markdown: d.markdown ?? null, summary: d.summary ?? null,
      video: t.file_id ? { fileId: t.file_id, live: t.file_deleted === null } : null,
    });
  }
  return items.sort((a, b) => a.at.localeCompare(b.at));
}

export interface VersionItem { version: number; createdAt: string; label: string | null; fileCount: number; totalBytes: number; files: { role: string; path: string; bytes: number }[] }

export async function codeVersions(pool: pg.Pool, projectId: string): Promise<VersionItem[]> {
  const { rows } = await pool.query(
    `select version, created_at, label, manifest, file_count, total_bytes from public.project_code_versions where project_id = $1 order by version desc`,
    [projectId],
  );
  return rows.map((r) => ({
    version: r.version, createdAt: r.created_at.toISOString(), label: r.label, fileCount: r.file_count, totalBytes: Number(r.total_bytes),
    files: (r.manifest as { role?: string; path?: string; bytes?: number }[]).map((f) => ({ role: String(f.role ?? ''), path: String(f.path ?? ''), bytes: Number(f.bytes ?? 0) })),
  }));
}

/** A live stored file of the project, of the given kind: its storage key (never sent to the page). */
export async function liveFile(pool: pg.Pool, projectId: string, fileId: string, kind: 'video' | 'reference'): Promise<{ storageKey: string; bytes: number } | null> {
  const { rows } = await pool.query(
    `select storage_key, bytes from public.project_files where id = $1 and project_id = $2 and kind = $3 and deleted_at is null`,
    [fileId, projectId, kind],
  );
  return rows.length ? { storageKey: rows[0].storage_key, bytes: Number(rows[0].bytes) } : null;
}

/** For the team: the turns that failed on our side, with the reason the customer never sees. */
export async function failedTurns(pool: pg.Pool, projectId: string): Promise<{ turnId: string; endedAt: string; reason: string | null }[]> {
  const { rows } = await pool.query(
    `select id, ended_at, internal_reason from public.project_turns where project_id = $1 and outcome = 'failed' order by ended_at desc limit 20`,
    [projectId],
  );
  return rows.map((r) => ({ turnId: r.id, endedAt: r.ended_at.toISOString(), reason: r.internal_reason }));
}
