// GET /api/projects: the creator's projects with their states (REQ-PROD-73).
// POST /api/projects (multipart: description, wants = "plan" | "video", pictures...): a new project, its reference
// pictures (within REQ-PROD-69's limits: lib/projects reduces and counts them), and the idea sent (screened first).
import { balance, } from '@backend/credits';
import { addReference, createProject, FfmpegMedia, ProjectsError, readProjectSetting } from '@backend/projects';
import { asCreatorChanging, asCreatorPolling, creatorMessage, HttpError, json, readBody } from '@/server/http';
import { projectsView } from '@/server/views';
import { pool } from '@/server/db';
import { store } from '@/server/store';
import { send, textOf, wantsOf } from '@/server/send';
import { UPLOAD_MAX_BYTES } from '@/server/constants';
import { requireCanWork } from '@/server/guard';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return asCreatorPolling(async (c) => json(await projectsView(c.creatorId)));
}

export async function POST(req: Request): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    // REQ-PROD-38 (decision 115), REQ-PROD-79 (decision 121): an unconfirmed or blocked account starts no work.
    await requireCanWork(c);
    const maxCount = readProjectSetting('REFERENCE_MAX_COUNT');
    // Read only after the origin and the session were checked, and only up to the most the form can need: the pictures
    // allowed at their largest, and the text.
    const raw = await readBody(req, UPLOAD_MAX_BYTES * maxCount + 100_000);
    let form: FormData;
    try {
      form = await new Response(new Uint8Array(raw), { headers: { 'content-type': req.headers.get('content-type') ?? '' } }).formData();
    } catch {
      throw new HttpError(400, 'Send the form.');
    }
    const text = textOf(form.get('description'));
    const wants = wantsOf(form.get('wants'));
    const pictures = form.getAll('pictures').filter((f): f is File => typeof f === 'object' && f !== null && 'arrayBuffer' in f && (f as File).size > 0);
    if (pictures.length > maxCount) throw new HttpError(400, `At most ${maxCount} pictures for a project.`);
    if (pictures.some((p) => p.size > UPLOAD_MAX_BYTES)) throw new HttpError(413, `A picture may be at most ${UPLOAD_MAX_BYTES / 1_000_000} MB.`);
    const db = pool();
    if ((await balance(db, c.creatorId)) <= 0) throw new HttpError(409, 'Your credit balance is at zero. Add credits first, then start a project.');

    const title = text.replace(/\s+/g, ' ').slice(0, 80);
    const { projectId } = await createProject(db, { creatorId: c.creatorId, title });
    const referenceIds: string[] = [];
    for (const p of pictures) {
      try {
        const r = await addReference({ db, store: store(), shrinker: new FfmpegMedia() }, { projectId, creatorId: c.creatorId, bytes: Buffer.from(await p.arrayBuffer()) });
        referenceIds.push(r.referenceId);
      } catch (e) {
        if (!(e instanceof ProjectsError)) throw e;
        const m = creatorMessage(e, 'new_project_picture');
        return json({ projectId, sent: false, message: `The project was made, but a picture was refused: ${m} Send your idea from the project's page.` }, 201);
      }
    }
    const a = await send(projectId, c.creatorId, { kind: 'idea', text, wants, referenceIds: referenceIds.length ? referenceIds : undefined });
    return json({ projectId, sent: a.ok, outcome: a.outcome, message: a.message }, 201);
  });
}
