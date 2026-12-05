// GET /api/media/file?t=<token>[&download=video.mp4]: a file of the LOCAL store through the link lib/projects signed for
// it (LocalLinkSigner: the stand-in, on this machine, for Supabase Storage's signed links; REQ-PROD-75, REQ-TECH-90).
// The token names the object and its expiry under an HMAC (MEDIA_LINK_SECRET); it was handed out only by lib/projects'
// videoLink, after the ownership check, and counted. Like a Supabase link it is a bearer link until it expires (and,
// here, the proxy also asks for a signed-in session). A file of a project marked deleted is refused (404) whatever the
// link (REQ-PROD-78). On the Supabase store this route does not serve anything: the
// links point at Supabase. Answers byte ranges, so a player can seek.
import fs from 'node:fs';
import { openLocalLink } from '@backend/projects';
import { HttpError, errorResponse } from '@/server/http';
import { localStore } from '@/server/store';
import { config } from '@/server/config';
import { pool } from '@/server/db';

export const dynamic = 'force-dynamic';

const TYPES: Record<string, string> = { mp4: 'video/mp4', png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export async function GET(req: Request): Promise<Response> {
  try {
    const local = localStore();
    if (!local) throw new HttpError(404, 'Not found.');
    const q = new URL(req.url).searchParams;
    const l = openLocalLink(config().mediaSecret, q.get('t'));
    if (!l.ok) throw new HttpError(l.why === 'expired' ? 410 : 403, l.why === 'expired' ? 'This link has expired. Reload the project\'s page for a new one.' : 'This link is not valid.');
    // REQ-PROD-78: a link to a file of a deleted project is refused as if the file did not exist, even within its life.
    const project = /^projects\/([0-9a-f-]{36})\//.exec(l.key)?.[1];
    if (!project) throw new HttpError(404, 'Not found.');
    const live = await pool().query(`select 1 from public.projects where id = $1 and deleted_at is null`, [project]);
    if (!live.rows.length) throw new HttpError(404, 'Not found.');
    if (!(await local.has(l.key))) throw new HttpError(404, 'Not found.');
    const size = await local.size(l.key);
    const head: Record<string, string> = {
      'content-type': TYPES[l.key.split('.').pop() ?? ''] ?? 'application/octet-stream',
      'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    };
    if (q.has('download')) head['content-disposition'] = 'attachment; filename="video.mp4"';
    const range = req.headers.get('range');
    if (range === null) {
      return new Response(new Uint8Array(await local.get(l.key)), { status: 200, headers: { ...head, 'content-length': String(size) } });
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    let start = NaN;
    let end = NaN;
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') {
        const suffix = Number(m[2]);
        start = suffix === 0 ? NaN : Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      }
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...head, 'content-range': `bytes */${size}` } });
    }
    const bytes = await local.getRange(l.key, start, end);
    return new Response(new Uint8Array(bytes), { status: 206, headers: { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
  } catch (e) {
    return errorResponse(e);
  }
}
