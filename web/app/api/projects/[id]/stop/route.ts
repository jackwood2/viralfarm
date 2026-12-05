// POST /api/projects/:id/stop: stop the agent's work (REQ-PROD-74), through lib/projects' requestStop: a queued project is
// taken off the queue at once; a running turn is stopped by the worker within about a second (what was charged stays
// charged, the files are saved, the project waits for the creator, nothing is raised to the team). The creator is the
// one signed in; another creator's project is not found.
import { requestStop } from '@backend/projects';
import { asCreatorChanging, HttpError, json, UUID } from '@/server/http';
import { pool } from '@/server/db';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    const r = await requestStop(pool(), { projectId: id, creatorId: c.creatorId });
    if (!r.ok) throw new HttpError(409, 'Nothing is being worked on in this project.');
    return json({ ok: true, message: r.stopping === 'queued' ? 'Stopped before it started.' : 'Stopping. What was made so far is kept.' });
  });
}
