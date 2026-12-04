// Reading a project back, as the creator's own pages show it (the public read API; tools/studio uses it): the creator's
// projects, the conversation (what was sent and what came back, without cost or internal reasons), the code versions
// with their time, a range of the stored video, and a reference picture. Every read checks the project is the
// creator's; nothing here writes.
import type { Db } from './db';
import { isUuid } from './db';
import { ProjectsError } from './errors';
import { assertOwner } from './projects';
import type { ProjectStore } from './store';
import { imageInfo, type ImageFormat } from './media';
import type { ProjectStatus, Wants } from './types';

export interface ProjectListItem { id: string; title: string | null; status: ProjectStatus; createdAt: string }

/** The creator's projects, newest first. */
export async function listProjects(db: Db, input: { creatorId: string }): Promise<ProjectListItem[]> {
  if (!isUuid(input.creatorId)) throw new ProjectsError('creatorId must be a UUID', 'invalid');
  const { rows } = await db.query(`select id, title, status, created_at from public.projects where creator_id = $1 order by created_at desc, id`, [input.creatorId]);
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, createdAt: (r.created_at as Date).toISOString() }));
}

/** One line of the conversation as the creator sees it: no cost, no internal reason. */
export type ConversationItem =
  | {
      from: 'creator'; at: string; inputId: string; kind: 'idea' | 'answer' | 'notes' | 'resume'; wants: Wants | null;
      text: string | null; referenceIds: string[]; marks: unknown[];
      /** How screening answered: pending, allowed or refused (with the reason shown to the creator). */
      screening: string; refusal: string | null;
    }
  | {
      from: 'agent'; at: string; turnId: string; outcome: string;
      text: string | null; title: string | null; markdown: string | null; summary: string | null;
      /** The video this turn delivered, and whether it is still the kept one (REQ-PROD-69: the latest only). */
      video: { fileId: string; live: boolean } | null;
    };

/** What was sent and what came back, in order. A crashed turn shows only that the work was interrupted and went on. */
export async function conversation(db: Db, input: { projectId: string; creatorId: string }): Promise<ConversationItem[]> {
  await assertOwner(db, input.projectId, input.creatorId);
  const inputs = (await db.query(
    `select id, kind, wants, payload, screening, refusal_reason, created_at from public.project_inputs where project_id = $1 order by created_at, id`,
    [input.projectId],
  )).rows;
  const turns = (await db.query(
    `select t.id, t.outcome, t.outcome_detail, t.ended_at, f.id as file_id, f.deleted_at as file_deleted
       from public.project_turns t
       left join public.project_files f on f.turn_id = t.id and f.kind = 'video'
      where t.project_id = $1 and t.ended_at is not null order by t.ended_at, t.id`,
    [input.projectId],
  )).rows;
  const items: ConversationItem[] = [];
  for (const i of inputs) {
    const p = (i.payload ?? {}) as Record<string, unknown>;
    items.push({
      from: 'creator', at: (i.created_at as Date).toISOString(), inputId: i.id, kind: i.kind, wants: i.wants,
      text: typeof p.text === 'string' ? p.text : null,
      referenceIds: Array.isArray(p.referenceIds) ? (p.referenceIds as string[]) : [],
      marks: Array.isArray(p.frameMarks) ? (p.frameMarks as unknown[]) : [],
      screening: i.screening, refusal: i.refusal_reason ?? null,
    });
  }
  for (const t of turns) {
    const d = (t.outcome_detail ?? {}) as Record<string, string | undefined>;
    const text =
      t.outcome === 'question' ? d.text ?? null
      : t.outcome === 'failed' || t.outcome === 'crashed' ? d.message ?? null
      : t.outcome === 'out_of_credits' ? 'Your credit balance ran out, so the work is paused and saved.'
      : null;
    items.push({
      from: 'agent', at: (t.ended_at as Date).toISOString(), turnId: t.id, outcome: t.outcome,
      text, title: d.title ?? null, markdown: d.markdown ?? null, summary: d.summary ?? null,
      video: t.file_id ? { fileId: t.file_id, live: t.file_deleted === null } : null,
    });
  }
  return items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export interface CodeVersionItem {
  version: number; createdAt: string; label: string | null; fileCount: number; totalBytes: number;
  files: { role: 'code' | 'voice'; path: string; bytes: number }[];
}

/** The saved versions of the video's code (and voice), newest first, with when each was saved. */
export async function codeVersions(db: Db, input: { projectId: string; creatorId: string }): Promise<CodeVersionItem[]> {
  await assertOwner(db, input.projectId, input.creatorId);
  const { rows } = await db.query(
    `select version, created_at, label, manifest, file_count, total_bytes from public.project_code_versions where project_id = $1 order by version desc`,
    [input.projectId],
  );
  return rows.map((r) => ({
    version: r.version, createdAt: (r.created_at as Date).toISOString(), label: r.label ?? null, fileCount: r.file_count, totalBytes: Number(r.total_bytes),
    files: (r.manifest as { role: 'code' | 'voice'; path: string; bytes: number }[]).map((f) => ({ role: f.role, path: f.path, bytes: Number(f.bytes) })),
  }));
}

export interface VideoRead {
  fileId: string;
  /** The whole video's length in bytes. */
  total: number;
  /** The bytes read: `start` to `end`, both included. */
  start: number;
  end: number;
  bytes: Buffer;
  sha256: string;
}

/**
 * The project's kept video (REQ-PROD-69: there is at most one), or a range of it. `fileId`, when given, must be the
 * kept one (an older video is gone). `range.end` is included and clipped to the video's end; a range that starts past
 * the end is refused ('invalid'). No video: 'not_found'.
 */
export async function readVideo(
  deps: { db: Db; store: ProjectStore },
  input: { projectId: string; creatorId: string; fileId?: string; range?: { start: number; end?: number } },
): Promise<VideoRead> {
  await assertOwner(deps.db, input.projectId, input.creatorId);
  if (input.fileId !== undefined && !isUuid(input.fileId)) throw new ProjectsError('fileId must be a UUID', 'invalid');
  const row = (await deps.db.query(
    `select id, storage_key, sha256 from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null and ($2::uuid is null or id = $2)`,
    [input.projectId, input.fileId ?? null],
  )).rows[0];
  if (!row) throw new ProjectsError('no such video kept for this project', 'not_found');
  const total = await deps.store.size(row.storage_key);
  const start = input.range?.start ?? 0;
  const asked = input.range?.end ?? total - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(asked) || start < 0 || asked < start || start >= total) {
    throw new ProjectsError(`not a byte range of a ${total}-byte video: ${start}-${input.range?.end ?? ''}`, 'invalid');
  }
  const end = Math.min(asked, total - 1);
  const bytes = await deps.store.getRange(row.storage_key, start, end);
  return { fileId: row.id, total, start, end, bytes, sha256: row.sha256 };
}

/** A kept reference picture of the project: its bytes as stored (encoded again on arrival) and its format and size. */
export async function readReference(
  deps: { db: Db; store: ProjectStore },
  input: { projectId: string; creatorId: string; referenceId: string },
): Promise<{ referenceId: string; format: ImageFormat; width: number; height: number; bytes: Buffer }> {
  await assertOwner(deps.db, input.projectId, input.creatorId);
  if (!isUuid(input.referenceId)) throw new ProjectsError('referenceId must be a UUID', 'invalid');
  const row = (await deps.db.query(
    `select id, storage_key, width, height from public.project_files where id = $1 and project_id = $2 and kind = 'reference' and deleted_at is null`,
    [input.referenceId, input.projectId],
  )).rows[0];
  if (!row) throw new ProjectsError('no such reference picture kept for this project', 'not_found');
  const bytes = await deps.store.get(row.storage_key);
  const info = imageInfo(bytes);
  if (!info) throw new ProjectsError('the stored reference is not a picture', 'refused_file');
  return { referenceId: row.id, format: info.format, width: row.width, height: row.height, bytes };
}
