// For the team (REQ-TECH-90: "What is stored and sent is counted per creator so its cost can be charged"; REQ-TECH-80):
// per creator and project, the links signed (what one full fetch of each sends) and the bytes stored. COUNTING ONLY:
// nothing here charges anyone; how storage and data transfer enter the price is the owner's open decision.
//
// Sent: project_media_links (supabase/migrations/20261205060100_project_media_links.sql), one row per link handed out.
// Stored: project_files, which records every stored object's bytes and life: kept from created_at until purged_at
// (an object marked deleted but not yet purged is still in storage, so still counted).
import type { Db } from './db';
import { int, isUuid } from './db';
import { ProjectsError } from './errors';

export interface MediaUsageRow {
  creatorId: string;
  projectId: string;
  /** Links signed in the period, and what one full fetch of each sends, summed (bytes). */
  linksSigned: number;
  linkedBytes: number;
  /** Objects in storage now (not purged), and their bytes. */
  storedObjects: number;
  storedBytes: number;
  /** Bytes in storage integrated over the period, in byte-hours (what a storage price per GB-month is applied to). */
  storedByteHours: number;
}

/**
 * Per creator and project: links signed and the bytes they may send, between `from` (included) and `to` (excluded);
 * bytes stored now; byte-hours stored over the same period. Every project with anything stored or linked appears.
 * Optional `creatorId` narrows it to one creator. Team-only: no ownership check (it is not a creator's read).
 */
export async function mediaUsage(db: Db, input: { from: Date; to: Date; creatorId?: string }): Promise<MediaUsageRow[]> {
  if (!(input.from instanceof Date) || !(input.to instanceof Date) || Number.isNaN(input.from.getTime()) || Number.isNaN(input.to.getTime()) || input.to <= input.from) {
    throw new ProjectsError('mediaUsage needs a period: from before to', 'invalid');
  }
  if (input.creatorId !== undefined && !isUuid(input.creatorId)) throw new ProjectsError('creatorId must be a UUID', 'invalid');
  const { rows } = await db.query(
    `with links as (
       select creator_id, project_id, count(*)::bigint as n, coalesce(sum(bytes), 0)::bigint as bytes
         from public.project_media_links
        where signed_at >= $1 and signed_at < $2 and ($3::uuid is null or creator_id = $3)
        group by creator_id, project_id),
     stored as (
       select p.creator_id, f.project_id,
              count(*) filter (where f.purged_at is null)::bigint as n,
              coalesce(sum(f.bytes) filter (where f.purged_at is null), 0)::bigint as bytes,
              coalesce(sum(f.bytes * extract(epoch from (least(coalesce(f.purged_at, $2), $2) - greatest(f.created_at, $1))) / 3600.0)
                       filter (where f.created_at < $2 and coalesce(f.purged_at, $2) > $1), 0)::double precision as byte_hours
         from public.project_files f join public.projects p on p.id = f.project_id
        where ($3::uuid is null or p.creator_id = $3)
        group by p.creator_id, f.project_id)
     select coalesce(l.creator_id, s.creator_id) as creator_id, coalesce(l.project_id, s.project_id) as project_id,
            coalesce(l.n, 0) as links, coalesce(l.bytes, 0) as linked_bytes,
            coalesce(s.n, 0) as stored_objects, coalesce(s.bytes, 0) as stored_bytes, coalesce(s.byte_hours, 0) as byte_hours
       from links l full join stored s on s.project_id = l.project_id
      order by 1, 2`,
    [input.from, input.to, input.creatorId ?? null],
  );
  return rows.map((r) => ({
    creatorId: r.creator_id,
    projectId: r.project_id,
    linksSigned: int(r.links),
    linkedBytes: int(r.linked_bytes),
    storedObjects: int(r.stored_objects),
    storedBytes: int(r.stored_bytes),
    storedByteHours: Number(r.byte_hours),
  }));
}
