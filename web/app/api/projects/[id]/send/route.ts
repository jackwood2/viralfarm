// POST /api/projects/:id/send {kind, text, wants, referenceIds?} or {kind: 'remake', version}: an answer, a change, a new
// idea, a resume (REQ-PROD-74; screened before it reaches the agent, REQ-PROD-68), or "make an earlier version again"
// (REQ-PROD-75, 69: lib/projects' requestRemake, the render tool at the price of a render, not a message to the agent).
// While the agent works, lib/projects refuses a new message (409): the page says to wait or stop the work.
import { asCreatorChanging, BODY, HttpError, json, readJson, UUID } from '@/server/http';
import { inputFrom, send } from '@/server/send';
import { requireCanWork } from '@/server/guard';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    // REQ-PROD-38, 79: an unconfirmed or blocked account continues and re-makes nothing.
    await requireCanWork(c);
    const a = await send(id, c.creatorId, inputFrom(await readJson(req, BODY.message)));
    return json(a, a.ok ? 200 : 409);
  });
}
