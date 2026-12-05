// GET /api/projects/:id: the project's page data (REQ-PROD-74 to 77), for the creator signed in only (404 otherwise).
// DELETE /api/projects/:id: the creator deletes the project (REQ-PROD-78; the page asks them to confirm first): lib/projects'
// deleteProject stops work in progress first (the existing stop), marks it deleted (when, by the user signed in) and, with
// PROJECT_DELETE_REMOVES_CONTENT on, removes its content. From then on every route, page and link answers 404 for it.
// Another creator's project, an unknown one and one already deleted: 404, alike.
import { deleteProject } from '@backend/projects';
import { asCreatorChanging, asCreatorPolling, HttpError, json, UUID } from '@/server/http';
import { projectPoll } from '@/server/views';
import { pool } from '@/server/db';
import { store } from '@/server/store';

export const dynamic = 'force-dynamic';

// Polled by the open page (REQ-PROD-74): limited per creator (server/limits.ts). With `since` (the stamp of what the
// page shows), one indexed query answers {unchanged: true} when nothing it shows has changed (server/views.ts).
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorPolling(async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    return json(await projectPoll(c.creatorId, id, new URL(req.url).searchParams.get('since')));
  });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    const r = await deleteProject({ db: pool(), store: store() }, { projectId: id, creatorId: c.creatorId, deletedBy: c.userId });
    return json({ ok: true, message: r.stopped === 'running' && !r.stopEnded ? 'Deleted. The work on it is being stopped.' : 'Deleted.' });
  }, 'delete_project');
}
