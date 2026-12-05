// GET /api/projects/:id: the project's page data (REQ-PROD-74 to 77), for the creator signed in only (404 otherwise).
import { asCreator, HttpError, json, UUID } from '@/server/http';
import { projectView } from '@/server/views';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreator(async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    return json(await projectView(c.creatorId, id));
  });
}
