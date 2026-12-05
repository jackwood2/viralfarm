// GET /api/media/video?p&f&e&s[&download=1]: the latest video through its short-lived link (REQ-PROD-75, REQ-TECH-90).
// The link must be signed for the creator signed in and not expired (web/server/media-link.ts, the seam until
// lib/projects signs its own); the bytes come from lib/projects' readVideo, which checks the project is theirs again.
// Answers byte ranges, so the page's player can seek.
import { readVideo } from '@backend/projects';
import { asCreator, HttpError } from '@/server/http';
import { checkLink } from '@/server/media-link';
import { pool } from '@/server/db';
import { store } from '@/server/store';

export const dynamic = 'force-dynamic';

const HEAD = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

export async function GET(req: Request): Promise<Response> {
  return asCreator(async (c) => {
    const q = new URL(req.url).searchParams;
    const l = checkLink('video', c.creatorId, q);
    if (!l.ok) throw new HttpError(l.why === 'expired' ? 410 : 403, l.why === 'expired' ? 'This link has expired. Reload the project\'s page for a new one.' : 'This link is not yours.');
    const deps = { db: pool(), store: store() };
    const base = { projectId: l.projectId, creatorId: c.creatorId, fileId: l.fileId };
    const size = (await readVideo(deps, { ...base, range: { start: 0, end: 0 } })).total;
    const extra: Record<string, string> = q.get('download') === '1' ? { 'content-disposition': 'attachment; filename="video.mp4"' } : {};
    const range = req.headers.get('range');
    if (range === null) {
      const v = await readVideo(deps, base);
      return new Response(new Uint8Array(v.bytes), { status: 200, headers: { ...HEAD, ...extra, 'content-length': String(size) } });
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
      return new Response(null, { status: 416, headers: { ...HEAD, 'content-range': `bytes */${size}` } });
    }
    const v = await readVideo(deps, { ...base, range: { start, end } });
    return new Response(new Uint8Array(v.bytes), { status: 206, headers: { ...HEAD, ...extra, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
  });
}
