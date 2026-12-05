// POST /api/projects/:id/references (the picture's bytes): one more reference picture for the project, reduced and
// counted by lib/projects (REQ-PROD-69). Answers its id, to cite in the next message.
import { addReference, FfmpegMedia } from '@backend/projects';
import { asCreatorChanging, HttpError, json, readBody, UUID } from '@/server/http';
import { pool } from '@/server/db';
import { store } from '@/server/store';
import { UPLOAD_MAX_BYTES } from '@/server/constants';
import { requireCanWork } from '@/server/guard';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    await requireCanWork(c); // REQ-PROD-38, 79
    // Read only after the origin and the session were checked, and only up to the largest picture accepted.
    const bytes = await readBody(req, UPLOAD_MAX_BYTES);
    if (!bytes.length) throw new HttpError(400, 'Send a picture.');
    const r = await addReference({ db: pool(), store: store(), shrinker: new FfmpegMedia() }, { projectId: id, creatorId: c.creatorId, bytes });
    return json({ referenceId: r.referenceId, width: r.width, height: r.height, reduced: r.reduced }, 201);
  });
}
