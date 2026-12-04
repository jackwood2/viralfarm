// What the TEAM view shows that lib/projects has no function for: the turns that failed on our side, with the reason
// the customer never sees, read straight from its table (read-only). Everything the customer's page shows comes from
// lib/projects' read API (listProjects, conversation, codeVersions, readVideo, readReference).
import type pg from 'pg';

/** For the team: the turns that failed on our side, with the reason the customer never sees. */
export async function failedTurns(pool: pg.Pool, projectId: string): Promise<{ turnId: string; endedAt: string; reason: string | null }[]> {
  const { rows } = await pool.query(
    `select id, ended_at, internal_reason from public.project_turns where project_id = $1 and outcome = 'failed' order by ended_at desc limit 20`,
    [projectId],
  );
  return rows.map((r) => ({ turnId: r.id, endedAt: r.ended_at.toISOString(), reason: r.internal_reason }));
}
