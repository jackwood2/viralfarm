// The conversation's record, kept in ViralFarm's storage (REQ-TECH-76): the Postgres implementation of the
// runner contract's SessionRecordStore, which lib/runner adapts to the Agent SDK's SessionStore.
//
// append: one transaction per batch; an entry carrying a `uuid` is kept once however often it is written
// (the SDK's own advice, docs/evidence/agent-sdk.md section 5). If the write fails, the failure is raised to
// the team (an `alerts` row, kind session_record_write_failed) and the record is marked incomplete, and the
// error is thrown on to the caller: the SDK then logs it, emits `mirror_error` and carries on, so the agent is
// not stopped (evidence section 5). The raising is best-effort: if the database cannot be reached at all,
// the alert goes to `onAlertFailed` (a log) instead.
//
// load: the record's entries in the order written, or null when nothing was ever written for the session.
import type pg from 'pg';
import { isUuid, raiseAlert } from './db';
import type { SessionRecordStore } from './types';

export interface PostgresSessionRecordStoreOptions {
  /** Where an alert goes when even the alert cannot be written. */
  onAlertFailed?: (detail: Record<string, unknown>, error: unknown) => void;
}

export class PostgresSessionRecordStore implements SessionRecordStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: PostgresSessionRecordStoreOptions = {},
  ) {}

  async append(projectId: string, sessionId: string, entries: unknown[]): Promise<void> {
    check(projectId, sessionId);
    if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
    if (entries.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into public.project_sessions (project_id, session_id) values ($1, $2) on conflict do nothing`,
        [projectId, sessionId],
      );
      for (const entry of entries) {
        const u = entryUuid(entry);
        await client.query(
          `insert into public.project_session_entries (project_id, session_id, entry_uuid, entry) values ($1, $2, $3, $4::jsonb)
           on conflict (project_id, session_id, entry_uuid) where entry_uuid is not null do nothing`,
          [projectId, sessionId, u, JSON.stringify(entry)],
        );
      }
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => {});
      await this.raise(projectId, sessionId, entries.length, e);
      throw e;
    } finally {
      client.release();
    }
  }

  async load(projectId: string, sessionId: string): Promise<unknown[] | null> {
    check(projectId, sessionId);
    const { rows } = await this.pool.query(
      `select entry from public.project_session_entries where project_id = $1 and session_id = $2 order by seq`,
      [projectId, sessionId],
    );
    return rows.length ? rows.map((r) => r.entry) : null;
  }

  private async raise(projectId: string, sessionId: string, entries: number, error: unknown): Promise<void> {
    const detail = { projectId, sessionId, entriesLost: entries, error: String((error as Error)?.message ?? error).slice(0, 500) };
    try {
      await this.pool.query(
        `insert into public.project_sessions (project_id, session_id, incomplete, write_failures) values ($1, $2, true, 1)
         on conflict (project_id, session_id) do update set incomplete = true, write_failures = project_sessions.write_failures + 1`,
        [projectId, sessionId],
      );
    } catch {
      // the alert below still says the record is incomplete
    }
    try {
      await raiseAlert(this.pool, 'session_record_write_failed', detail);
    } catch (e) {
      this.opts.onAlertFailed?.(detail, e);
    }
  }
}

function check(projectId: string, sessionId: string): void {
  if (!isUuid(projectId)) throw new TypeError('projectId must be a UUID');
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw new TypeError('sessionId must be a non-empty string');
}

function entryUuid(entry: unknown): string | null {
  const u = entry && typeof entry === 'object' ? (entry as { uuid?: unknown }).uuid : undefined;
  return typeof u === 'string' && u.length > 0 && u.length <= 200 ? u : null;
}

/**
 * Whether the record of a session can be resumed: it exists, holds entries, was never marked incomplete,
 * and loads. A load that throws counts as "cannot" (REQ-TECH-75: a new conversation is started instead).
 */
export async function sessionResumable(
  db: pg.Pool,
  store: SessionRecordStore,
  projectId: string,
  sessionId: string,
): Promise<{ resumable: true } | { resumable: false; why: string }> {
  const s = await db.query(`select incomplete from public.project_sessions where project_id = $1 and session_id = $2`, [projectId, sessionId]);
  if (s.rows[0]?.incomplete) return { resumable: false, why: 'a write of the record failed, so it may be missing entries' };
  try {
    const entries = await store.load(projectId, sessionId);
    if (!entries || entries.length === 0) return { resumable: false, why: 'no record of the conversation is stored' };
    return { resumable: true };
  } catch (e) {
    return { resumable: false, why: `the record could not be read: ${String((e as Error)?.message ?? e).slice(0, 300)}` };
  }
}
