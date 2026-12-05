// GET /api/media/reference?p&f&e&s: one of the project's reference pictures through its short-lived link
// (REQ-TECH-90), for the creator it was signed for; bytes from lib/projects' readReference.
import { readReference } from '@backend/projects';
import { asCreator, HttpError } from '@/server/http';
import { checkLink } from '@/server/media-link';
import { pool } from '@/server/db';
import { store } from '@/server/store';

export const dynamic = 'force-dynamic';

const TYPES: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export async function GET(req: Request): Promise<Response> {
  return asCreator(async (c) => {
    const l = checkLink('reference', c.creatorId, new URL(req.url).searchParams);
    if (!l.ok) throw new HttpError(l.why === 'expired' ? 410 : 403, l.why === 'expired' ? 'This link has expired.' : 'This link is not yours.');
    const r = await readReference({ db: pool(), store: store() }, { projectId: l.projectId, creatorId: c.creatorId, referenceId: l.fileId });
    return new Response(new Uint8Array(r.bytes), {
      status: 200,
      headers: { 'content-type': TYPES[r.format] ?? 'application/octet-stream', 'content-length': String(r.bytes.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
    });
  });
}
