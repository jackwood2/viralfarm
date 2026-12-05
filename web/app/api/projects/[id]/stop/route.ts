// POST /api/projects/:id/stop: stop the agent's work (REQ-PROD-74).
//
// SHIM: lib/projects has no stop operation. The request is checked here (the creator's own project, work under way)
// and passed to the worker as a Postgres notification (pg_notify on STOP_CHANNEL, carrying only the project's id). The
// worker (tools/worker/run-worker.ts) aborts the turn of that project: what was made is saved, and the project waits
// for the creator again with the message "You stopped the work". A worker that is not running misses it.
import { projectState } from '@backend/projects';
import { asCreatorChanging, HttpError, json, UUID } from '@/server/http';
import { pool } from '@/server/db';
import { STOP_CHANNEL } from '@/server/constants';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    const db = pool();
    const s = await projectState(db, { projectId: id, creatorId: c.creatorId });
    if (s.status !== 'queued' && s.status !== 'running') throw new HttpError(409, 'Nothing is being worked on in this project.');
    await db.query(`select pg_notify($1, $2)`, [STOP_CHANNEL, id]);
    return json({ ok: true, message: 'Stopping. What was made so far is kept.' });
  });
}
