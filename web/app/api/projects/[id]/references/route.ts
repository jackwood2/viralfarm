// POST /api/projects/:id/references (the picture's bytes): one more reference picture for the project, reduced and
// counted by lib/projects (REQ-PROD-69). Answers its id, to cite in the next message.
import { addReference, FfmpegMedia } from '@backend/projects';
import { asCreatorChanging, HttpError, json, UUID } from '@/server/http';
import { pool } from '@/server/db';
import { store } from '@/server/store';
import { UPLOAD_MAX_BYTES } from '@/server/constants';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new HttpError(404, 'Not found.');
    const declared = Number(req.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) throw new HttpError(413, 'Too large.');
    const bytes = Buffer.from(await req.arrayBuffer());
    if (!bytes.length) throw new HttpError(400, 'Send a picture.');
    if (bytes.length > UPLOAD_MAX_BYTES) throw new HttpError(413, 'Too large.');
    const r = await addReference({ db: pool(), store: store(), shrinker: new FfmpegMedia() }, { projectId: id, creatorId: c.creatorId, bytes });
    return json({ referenceId: r.referenceId, width: r.width, height: r.height, reduced: r.reduced }, 201);
  });
}
