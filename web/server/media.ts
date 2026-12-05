// REQ-PROD-75, REQ-TECH-90: the links the creator's pages show to the latest video. Signed only by lib/projects'
// videoLink (after checking the project is the creator's; each link handed out is counted per creator), valid
// MEDIA_LINK_SECONDS (at most 900, enforced by lib/projects). A page asks for the project every PROJECT_POLL_MS: the
// link it got is given again while more than half its life is left, so a page open for an hour signs (and counts) a few
// links, not one every poll. Kept per creator, project and file only: never shared between creators.
import { videoLink, type VideoLink } from '@backend/projects';
import { pool } from './db';
import { links } from './store';
import { mediaEnv } from './config';

const cache = new Map<string, { link: VideoLink; renewAfter: number; expires: number }>();

export async function videoLinkFor(creatorId: string, projectId: string, fileId: string): Promise<{ url: string; downloadUrl: string; expiresAt: string }> {
  const key = `${creatorId}/${projectId}/${fileId}`;
  const now = Date.now();
  for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
  let hit = cache.get(key);
  if (!hit || hit.renewAfter <= now) {
    const link = await videoLink({ db: pool(), links: links(), env: mediaEnv() }, { projectId, creatorId, fileId });
    const expires = Date.parse(link.expiresAt);
    hit = { link, expires, renewAfter: now + (expires - now) / 2 };
    cache.set(key, hit);
  }
  const u = hit.link.url;
  // Supabase Storage answers a signed link with `download=<name>` as an attachment; this app's local route does too.
  return { url: u, downloadUrl: `${u}${u.includes('?') ? '&' : '?'}download=video.mp4`, expiresAt: hit.link.expiresAt };
}
