// How lib/projects talks to Postgres: lib/credits' Db and Tx types and its transaction helper (a pool, a
// client inside the caller's transaction, or a client outside one), reused, not copied.
export { atomically, int, type Db, type Tx } from '../credits/db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

/** Writes one row of the existing `alerts` table (delivered to the team by lib/ops). */
export async function raiseAlert(
  db: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  kind: string,
  detail: Record<string, unknown>,
): Promise<void> {
  await db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [kind, JSON.stringify(detail)]);
}
