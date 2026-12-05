// GET /api/projects/:id: the project's page data (REQ-PROD-74 to 77), for the creator signed in only (404 otherwise).
import { asCreatorPolling, HttpError, json, UUID } from '@/server/http';
import { projectPoll } from '@/server/views';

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
