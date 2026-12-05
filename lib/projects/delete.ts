// REQ-PROD-78 (DECISIONS-PENDING 97, 101): deleting a project. By default it is only MARKED deleted
// (projects.deleted_at, deleted_by): from then on every read, list, send, re-make, stop, media read and signed link of
// lib/projects treats it as not found, for its creator and for anyone else (assertOwner and lockProject in projects.ts,
// listProjects in read.ts), the worker never claims its work again, and the creators' row-level security hides its rows.
// Nothing is removed.
//
// With PROJECT_DELETE_REMOVES_CONTENT on, deleting also removes its content for good (removeProjectContent):
//   storage   every object under projects/<id>/ (the video, kept finals, references, code and voice blobs, strays)
//   DELETED   project_code_versions, project_sessions, project_session_entries (the code versions and the conversation's
//             record)
//   EMPTIED   project_inputs.payload ('{}'; a remake keeps {"version": n}) and refusal_reason ('[removed]');
//             project_turns.outcome_detail ('{}') and internal_reason (null); project_files.render_request (null), every
//             file row marked deleted and purged; project_commands.command (''); projects.title and session_id (null)
//   KEPT      every credit entry (charges, refunds, with their provider costs and rates), credit_model_calls,
//             container_runs, project_media_links, project_stop_requests, alerts; and of the rows emptied above, their
//             ids, kinds, times, costs, sizes, hashes and outcomes: what was charged and what the team's books need
//             (crash reports, cost per project, stored and sent bytes), without the project's content.
// Removal is safe to repeat and to resume after a crash half-way: storage first (removing what is already gone is not an
// error), then one transaction for the rows; projects.content_removed_at is written last, in that transaction. A project
// still being worked on is left 'pending' (nothing removed) until its turn has ended. removeDeletedProjectsContent does
// the same for every project already marked and not yet removed (for a later job; nothing schedules it).
//
// The database allows the removal only for a project marked deleted and only inside a transaction that names it
// (`viralfarm.remove_project_content`): supabase/migrations/20261205110000_project_deletion.sql.
import type pg from 'pg';
import { atomically, isUuid } from './db';
import { ProjectsError } from './errors';
import { removeProjectFiles, type ProjectStore } from './store';
import type { Env } from './config';

/** The switch (REQ-PROD-78): off unless set to one of the "on" words. Anything else but the "off" words is refused. */
export function deleteRemovesContent(env: Env = process.env): boolean {
  const raw = (env.PROJECT_DELETE_REMOVES_CONTENT ?? '').trim().toLowerCase();
  if (['', '0', 'false', 'off', 'no'].includes(raw)) return false;
  if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
  throw new ProjectsError(`PROJECT_DELETE_REMOVES_CONTENT must be on or off (1/0, true/false), got "${raw}"`, 'config');
}

/** How long deleteProject waits for a running turn to stop before it returns (removal then waits for the job). */
export const DELETE_STOP_WAIT_MS = 30_000;

export interface DeleteDeps {
  db: pg.Pool;
  store: ProjectStore;
  env?: Env;
  /** How long to wait for a running turn to end (default DELETE_STOP_WAIT_MS). */
  stopWaitMs?: number;
}

export interface DeleteResult {
  ok: true;
  /** What was stopped first: work waiting in the queue, a running turn, or nothing. */
  stopped: 'queued' | 'running' | null;
  /** Whether the running turn had ended when this returned (always true when nothing was running). */
  stopEnded: boolean;
  /** off: the switch is off, nothing removed; done: content removed; pending: a turn is still open, removal waits. */
  removal: 'off' | 'done' | 'pending';
}

/**
 * The creator deletes a project of theirs (REQ-PROD-78), after confirming on the page. In one transaction under the
 * project's row lock: work waiting in the queue is taken off it, a running turn is asked to stop (the existing stop:
 * project_stop_requests, seen by its worker within about a second; charges stay, nothing is returned), a pause for
 * credits is ended (so the resume sweep never takes it), and the project is marked deleted (when, by `deletedBy`, the
 * Supabase user id that asked). Then, if a turn was running, waits up to `stopWaitMs` for it to end. With the switch on,
 * removes the content (removeProjectContent). Another creator's project, an unknown one and one already deleted are
 * 'not_found', alike.
 */
export async function deleteProject(
  deps: DeleteDeps,
  input: { projectId: string; creatorId: string; deletedBy: string },
): Promise<DeleteResult> {
  if (!isUuid(input.projectId) || !isUuid(input.creatorId)) throw new ProjectsError('projectId and creatorId must be UUIDs', 'invalid');
  if (!isUuid(input.deletedBy)) throw new ProjectsError('deletedBy must be the UUID of the user who asked', 'invalid');
  const removes = deleteRemovesContent(deps.env); // a malformed switch refuses before anything is written
  const stopped = await atomically(deps.db, async (tx) => {
    const { rows } = await tx.query(`select id, creator_id, status, deleted_at from public.projects where id = $1 for update`, [input.projectId]);
    if (!rows.length || rows[0].creator_id !== input.creatorId || rows[0].deleted_at !== null) {
      throw new ProjectsError('no such project for this creator', 'not_found');
    }
    let what: DeleteResult['stopped'] = null;
    if (rows[0].status === 'queued') {
      await tx.query(`update public.projects set status = 'awaiting_input', work_input_id = null where id = $1`, [input.projectId]);
      what = 'queued';
    } else if (rows[0].status === 'paused_no_credits') {
      await tx.query(`update public.projects set status = 'awaiting_input', work_input_id = null where id = $1`, [input.projectId]);
    } else if (rows[0].status === 'running') {
      const t = (await tx.query(`select id from public.project_turns where project_id = $1 and ended_at is null`, [input.projectId])).rows[0];
      if (t) {
        await tx.query(
          `insert into public.project_stop_requests (project_id, turn_id, creator_id) values ($1, $2, $3) on conflict (turn_id) do nothing`,
          [input.projectId, t.id, input.creatorId],
        );
        what = 'running';
      }
    }
    await tx.query(
      `update public.projects set deleted_at = now(), deleted_by = $2, sending_input_id = null, sending_until = null where id = $1`,
      [input.projectId, input.deletedBy],
    );
    return what;
  });
  let stopEnded = true;
  if (stopped === 'running') stopEnded = await turnEnded(deps.db, input.projectId, deps.stopWaitMs ?? DELETE_STOP_WAIT_MS);
  if (!removes) return { ok: true, stopped, stopEnded, removal: 'off' };
  const removal = await removeProjectContent({ db: deps.db, store: deps.store }, input.projectId);
  return { ok: true, stopped, stopEnded, removal };
}

async function turnEnded(db: pg.Pool, projectId: string, waitMs: number): Promise<boolean> {
  const end = Date.now() + waitMs;
  for (;;) {
    const open = (await db.query(`select 1 from public.project_turns where project_id = $1 and ended_at is null`, [projectId])).rows.length > 0;
    if (!open) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Removes a deleted project's content for good (the header of this file says exactly what goes and what stays). Safe to
 * repeat ('done' again, nothing more done) and to resume after a crash half-way. 'pending' while a turn of it is still
 * open (its worker may still save files): nothing is removed then. Refused ('not_allowed') for a project not marked
 * deleted; 'not_found' for an unknown one. Called by deleteProject with the switch on, and by the later job
 * (removeDeletedProjectsContent) whatever the switch says.
 */
export async function removeProjectContent(deps: { db: pg.Pool; store: ProjectStore }, projectId: string): Promise<'done' | 'pending'> {
  if (!isUuid(projectId)) throw new ProjectsError('projectId must be a UUID', 'invalid');
  const before = (await deps.db.query(
    `select deleted_at, content_removed_at, status, exists (select 1 from public.project_turns t where t.project_id = p.id and t.ended_at is null) as open
       from public.projects p where id = $1`,
    [projectId],
  )).rows[0];
  if (!before) throw new ProjectsError('no such project', 'not_found');
  if (before.deleted_at === null) throw new ProjectsError('only a project marked deleted has its content removed', 'not_allowed');
  if (before.content_removed_at !== null) return 'done';
  if (before.open || before.status === 'running') return 'pending';

  // 1. Storage: every object under the project's prefix (recorded or stray). Repeating it removes what is left.
  await removeProjectFiles(deps.store, projectId);

  // 2. The rows, in one transaction that names the project for the database's guards; marked done last.
  return atomically(deps.db, async (tx) => {
    const p = (await tx.query(
      `select deleted_at, content_removed_at, status, exists (select 1 from public.project_turns t where t.project_id = p.id and t.ended_at is null) as open
         from public.projects p where id = $1 for update`,
      [projectId],
    )).rows[0];
    if (p.content_removed_at !== null) return 'done' as const;
    if (p.open || p.status === 'running') return 'pending' as const;
    await tx.query(`select set_config('viralfarm.remove_project_content', $1, true)`, [projectId]);
    await tx.query(`delete from public.project_session_entries where project_id = $1`, [projectId]);
    await tx.query(`delete from public.project_sessions where project_id = $1`, [projectId]);
    await tx.query(`delete from public.project_code_versions where project_id = $1`, [projectId]);
    await tx.query(
      `update public.project_inputs
          set payload = case when kind = 'remake' then jsonb_build_object('version', payload -> 'version') else '{}'::jsonb end,
              refusal_reason = case when refusal_reason is null then null else '[removed]' end
        where project_id = $1`,
      [projectId],
    );
    await tx.query(`update public.project_turns set outcome_detail = '{}'::jsonb, internal_reason = null where project_id = $1`, [projectId]);
    await tx.query(
      `update public.project_files set render_request = null, deleted_at = coalesce(deleted_at, now()), purged_at = coalesce(purged_at, now())
        where project_id = $1`,
      [projectId],
    );
    await tx.query(`update public.project_commands set command = '' where project_id = $1 and command <> ''`, [projectId]);
    await tx.query(`update public.projects set title = null, session_id = null, content_removed_at = now() where id = $1`, [projectId]);
    return 'done' as const;
  });
}

/**
 * For a later job (not scheduled; REQ-PROD-78 "a job can do the same later for projects already marked"): removes the
 * content of every project marked deleted and not yet removed, oldest deletion first, at most `limit`. Each project on
 * its own; one that fails is reported and the others go on.
 */
export async function removeDeletedProjectsContent(
  deps: { db: pg.Pool; store: ProjectStore },
  opts: { limit?: number } = {},
): Promise<{ done: string[]; pending: string[]; failed: { projectId: string; error: string }[] }> {
  const { rows } = await deps.db.query(
    `select id from public.projects where deleted_at is not null and content_removed_at is null order by deleted_at, id limit $1`,
    [opts.limit ?? 100],
  );
  const out = { done: [] as string[], pending: [] as string[], failed: [] as { projectId: string; error: string }[] };
  for (const r of rows) {
    try {
      (await removeProjectContent(deps, r.id)) === 'done' ? out.done.push(r.id) : out.pending.push(r.id);
    } catch (e) {
      out.failed.push({ projectId: r.id, error: String((e as Error)?.message ?? e).slice(0, 500) });
    }
  }
  return out;
}
