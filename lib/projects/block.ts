// REQ-PROD-79 as amended (decision 121): a person on the team BLOCKS an account, stating a reason, or unblocks it.
//
// A blocked creator can sign in and see their projects and balance but cannot start or continue work or buy anything;
// work in progress is stopped; nothing is taken from their balance; unblocking restores everything; both are recorded.
//
//   block     in one transaction: every live project of the creator locked (the order sendInput and the worker's claim
//             take: the project first, then the creator), the creator's row locked FOR UPDATE, a `block` row written
//             (creator_blocks: who, why, when); work waiting in the queue is taken off it (the project waits for the
//             creator, as the creator's own stop does); a running turn is asked to stop (project_stop_requests, seen by
//             its worker within about a second: what was charged stays charged, the files are saved, nothing is raised);
//             a pause for credits stays a pause (the resume sweep skips a blocked creator, tools/worker). No credit entry
//             is written.
//   enforced  by the database for every writer: a blocked creator's project is never queued and never claimed
//             (supabase/migrations/20261205130100_creator_blocks.sql); the worker's claim skips a blocked creator's
//             queued work (worker.ts); the web app refuses a blocked creator's work, checkout and plan change
//             (web/server/guard.ts).
//   unblock   an `unblock` row: the creator can send, resume, re-make and buy again; a project paused for credits goes on
//             by itself when credits arrive, as before; one whose work was stopped waits for them, as after their own
//             stop.
import { atomically, isUuid, type Db, type Tx } from './db';
import { ProjectsError } from './errors';

export interface BlockActor {
  /** The Supabase user id of the person on the team. */
  userId: string;
  email: string | null;
}

export interface BlockState {
  blocked: boolean;
  /** The latest block or unblock, if any. */
  last: null | { action: 'block' | 'unblock'; reason: string; by: string; at: Date };
}

/** Whether the creator is blocked now, and the latest action (one indexed read). */
export async function blockState(db: Db, creatorId: string): Promise<BlockState> {
  if (!isUuid(creatorId)) throw new ProjectsError('creatorId must be a UUID', 'invalid');
  const { rows } = await db.query(
    `select action, reason, coalesce(actor_email, actor_user_id::text) as by, at from public.creator_blocks
      where creator_id = $1 order by id desc limit 1`,
    [creatorId],
  );
  if (!rows.length) return { blocked: false, last: null };
  return { blocked: rows[0].action === 'block', last: { action: rows[0].action, reason: rows[0].reason, by: rows[0].by, at: rows[0].at } };
}

export const isBlocked = async (db: Db, creatorId: string): Promise<boolean> => (await blockState(db, creatorId)).blocked;

function checkReason(reason: unknown): string {
  const r = typeof reason === 'string' ? reason.trim() : '';
  if (r.length < 3 || r.length > 2000) throw new ProjectsError('say why, in a few words (3 to 2,000 characters)', 'invalid');
  return r;
}

async function lockAll(tx: Tx, creatorId: string): Promise<{ id: string; status: string }[]> {
  const projects = (await tx.query(
    `select id, status from public.projects where creator_id = $1 and deleted_at is null order by id for update`,
    [creatorId],
  )).rows as { id: string; status: string }[];
  const c = await tx.query(`select 1 from public.creators where id = $1 for update`, [creatorId]);
  if (!c.rows.length) throw new ProjectsError('no such creator', 'not_found');
  return projects;
}

export interface BlockResult {
  /** True when the creator was already blocked: nothing was written or stopped. */
  already: boolean;
  /** Projects whose queued work was taken off the queue, and those whose running turn was asked to stop. */
  unqueued: string[];
  stopping: string[];
}

/** Blocks the creator (see the top of this file). Inside the caller's transaction when given a client. */
export async function blockCreator(db: Db, input: { creatorId: string; reason: string; by: BlockActor }): Promise<BlockResult> {
  if (!isUuid(input.creatorId) || !isUuid(input.by.userId)) throw new ProjectsError('creatorId and the actor must be UUIDs', 'invalid');
  const reason = checkReason(input.reason);
  return atomically(db, async (tx) => {
    const projects = await lockAll(tx, input.creatorId);
    if ((await blockState(tx, input.creatorId)).blocked) return { already: true, unqueued: [], stopping: [] };
    await tx.query(
      `insert into public.creator_blocks (creator_id, action, reason, actor_user_id, actor_email) values ($1, 'block', $2, $3, $4)`,
      [input.creatorId, reason, input.by.userId, input.by.email],
    );
    const unqueued: string[] = [];
    const stopping: string[] = [];
    for (const p of projects) {
      if (p.status === 'queued') {
        await tx.query(`update public.projects set status = 'awaiting_input', work_input_id = null where id = $1`, [p.id]);
        unqueued.push(p.id);
      } else if (p.status === 'running') {
        const t = (await tx.query(`select id from public.project_turns where project_id = $1 and ended_at is null`, [p.id])).rows[0];
        if (t) {
          await tx.query(
            `insert into public.project_stop_requests (project_id, turn_id, creator_id) values ($1, $2, $3) on conflict (turn_id) do nothing`,
            [p.id, t.id, input.creatorId],
          );
          stopping.push(p.id);
        }
      }
    }
    return { already: false, unqueued, stopping };
  });
}

/** Unblocks the creator. Returns false when they were not blocked (nothing written). */
export async function unblockCreator(db: Db, input: { creatorId: string; reason: string; by: BlockActor }): Promise<boolean> {
  if (!isUuid(input.creatorId) || !isUuid(input.by.userId)) throw new ProjectsError('creatorId and the actor must be UUIDs', 'invalid');
  const reason = checkReason(input.reason);
  return atomically(db, async (tx) => {
    await lockAll(tx, input.creatorId);
    if (!(await blockState(tx, input.creatorId)).blocked) return false;
    await tx.query(
      `insert into public.creator_blocks (creator_id, action, reason, actor_user_id, actor_email) values ($1, 'unblock', $2, $3, $4)`,
      [input.creatorId, reason, input.by.userId, input.by.email],
    );
    return true;
  });
}
