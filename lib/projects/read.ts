// Reading a project back, as the creator's own pages show it (the public read API; tools/studio uses it): the creator's
// projects, the conversation (what was sent and what came back, without cost or internal reasons), the code versions
// with their time, a range of the stored video, a reference picture, and signed links to the video and the references
// (REQ-TECH-90). Every read checks the project is the creator's; nothing here writes.
import type { Db } from './db';
import { isUuid } from './db';
import { ProjectsError } from './errors';
import { assertOwner } from './projects';
import { isMissingObject, type MediaLink, type MediaLinkSigner, type ProjectStore } from './store';
import { imageInfo, type ImageFormat } from './media';
import { readProjectSetting, type Env } from './config';
import type { ProjectStatus, Wants } from './types';
import type pg from 'pg';

export interface ProjectListItem { id: string; title: string | null; status: ProjectStatus; createdAt: string }

/** The creator's projects, newest first. A project marked deleted is not listed (REQ-PROD-78). */
export async function listProjects(db: Db, input: { creatorId: string }): Promise<ProjectListItem[]> {
  if (!isUuid(input.creatorId)) throw new ProjectsError('creatorId must be a UUID', 'invalid');
  const { rows } = await db.query(
    `select id, title, status, created_at from public.projects where creator_id = $1 and deleted_at is null order by created_at desc, id`,
    [input.creatorId],
  );
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, createdAt: (r.created_at as Date).toISOString() }));
}

/** One line of the conversation as the creator sees it: no cost, no internal reason. */
export type ConversationItem =
  | {
      from: 'creator'; at: string; inputId: string; kind: 'idea' | 'answer' | 'notes' | 'resume' | 'remake'; wants: Wants | null;
      text: string | null; referenceIds: string[]; marks: unknown[];
      /** A remake (REQ-PROD-69): the version asked to be made again. */
      version: number | null;
      /** How screening answered: pending, allowed or refused (with the reason shown to the creator). */
      screening: string; refusal: string | null;
    }
  | {
      from: 'agent'; at: string; turnId: string; outcome: string;
      text: string | null; title: string | null; markdown: string | null; summary: string | null;
      /** The video this turn delivered, and whether it is still the kept one (REQ-PROD-69: the latest only). */
      video: { fileId: string; live: boolean } | null;
    };

/**
 * What was sent and what came back, in order. A crashed turn shows only that the work was interrupted and went on; a turn
 * handed over at a normal stop of a worker, only that the work went on.
 */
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
      version: i.kind === 'remake' && typeof p.version === 'number' ? p.version : null,
      screening: i.screening, refusal: i.refusal_reason ?? null,
    });
  }
  for (const t of turns) {
    const d = (t.outcome_detail ?? {}) as Record<string, string | undefined>;
    const text =
      t.outcome === 'question' ? d.text ?? null
      : t.outcome === 'failed' || t.outcome === 'crashed' || t.outcome === 'stopped' || t.outcome === 'handed_over' ? d.message ?? null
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

export interface VideoLink {
  fileId: string;
  /** Works without our keys until `expiresAt` (MEDIA_LINK_SECONDS), then fails. Plays and seeks (it answers ranges). */
  url: string;
  expiresAt: string;
  /** The video's length: what one full fetch of the link sends (REQ-TECH-90: what is sent is counted per creator). */
  bytes: number;
  sha256: string;
}

/**
 * REQ-TECH-90: a link to the project's kept video, signed for this creator after checking the project is theirs, valid
 * for MEDIA_LINK_SECONDS. `fileId`, when given, must be the kept one. Another creator's project, or no kept video:
 * 'not_found', and nothing is signed. (readVideo, above, stays: the studio reads ranges through the back end.)
 */
export async function videoLink(
  deps: { db: Db; links: MediaLinkSigner; env?: Env },
  input: { projectId: string; creatorId: string; fileId?: string },
): Promise<VideoLink> {
  const seconds = readProjectSetting('MEDIA_LINK_SECONDS', deps.env);
  await assertOwner(deps.db, input.projectId, input.creatorId);
  if (input.fileId !== undefined && !isUuid(input.fileId)) throw new ProjectsError('fileId must be a UUID', 'invalid');
  const row = (await deps.db.query(
    `select id, storage_key, sha256, bytes from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null and ($2::uuid is null or id = $2)`,
    [input.projectId, input.fileId ?? null],
  )).rows[0];
  if (!row) throw new ProjectsError('no such video kept for this project', 'not_found');
  const link = await signOrNotFound(deps.links, row.storage_key, seconds, 'the kept video');
  await recordLink(deps.db, { creatorId: input.creatorId, projectId: input.projectId, fileId: row.id, kind: 'video', bytes: Number(row.bytes), seconds });
  return { fileId: row.id, url: link.url, expiresAt: link.expiresAt, bytes: Number(row.bytes), sha256: row.sha256 };
}

export interface ReferenceLink {
  referenceId: string;
  url: string;
  expiresAt: string;
  format: ImageFormat;
  width: number;
  height: number;
  bytes: number;
}

/** REQ-TECH-90: a link to one of the project's kept reference pictures, signed as videoLink signs. */
export async function referenceLink(
  deps: { db: Db; links: MediaLinkSigner; env?: Env },
  input: { projectId: string; creatorId: string; referenceId: string },
): Promise<ReferenceLink> {
  const seconds = readProjectSetting('MEDIA_LINK_SECONDS', deps.env);
  await assertOwner(deps.db, input.projectId, input.creatorId);
  if (!isUuid(input.referenceId)) throw new ProjectsError('referenceId must be a UUID', 'invalid');
  const row = (await deps.db.query(
    `select id, storage_key, width, height, bytes from public.project_files where id = $1 and project_id = $2 and kind = 'reference' and deleted_at is null`,
    [input.referenceId, input.projectId],
  )).rows[0];
  if (!row) throw new ProjectsError('no such reference picture kept for this project', 'not_found');
  const ext = String(row.storage_key).split('.').pop();
  const format: ImageFormat = ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext === 'gif' ? 'gif' : ext === 'webp' ? 'webp' : 'png';
  const link = await signOrNotFound(deps.links, row.storage_key, seconds, 'the reference picture');
  await recordLink(deps.db, { creatorId: input.creatorId, projectId: input.projectId, fileId: row.id, kind: 'reference', bytes: Number(row.bytes), seconds });
  return { referenceId: row.id, url: link.url, expiresAt: link.expiresAt, format, width: row.width, height: row.height, bytes: Number(row.bytes) };
}

/**
 * REQ-TECH-90 / REQ-TECH-80: every link handed to a creator is counted (who, which project and file, what one full fetch
 * sends, for how long). Written after signing and before the link is returned: a link that could not be counted is
 * never handed out (the error reaches the caller). Counting only; nothing is charged for it here.
 */
async function recordLink(db: Db, r: { creatorId: string; projectId: string; fileId: string; kind: 'video' | 'reference'; bytes: number; seconds: number }): Promise<void> {
  await db.query(
    `insert into public.project_media_links (creator_id, project_id, file_id, kind, bytes, seconds, expires_at)
     values ($1, $2, $3, $4, $5, $6::int, now() + make_interval(secs => $6::int))`,
    [r.creatorId, r.projectId, r.fileId, r.kind, r.bytes, r.seconds],
  );
}

async function signOrNotFound(links: MediaLinkSigner, key: string, seconds: number, what: string): Promise<MediaLink> {
  try {
    return await links.signLink(key, seconds);
  } catch (e) {
    if (isMissingObject(e)) throw new ProjectsError(`${what} is recorded but not in storage`, 'not_found');
    throw e;
  }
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

// ---------------------------------------------------------------------------------------------------
// REQ-PROD-74: what the agent is doing now, for the creator's page
// ---------------------------------------------------------------------------------------------------

/**
 * The step a working project is on, in plain words, from the NAME of the last tool the agent called in the running
 * turn (the conversation's record since the turn began). Only these fixed labels ever leave here: never a tool's input,
 * the agent's text or its thinking, a file name or a path. Unknown tools read as WORKING.
 */
export const STEP_LABELS: Readonly<Record<string, string>> = {
  write_file: 'Writing the video\'s code',
  read_file: 'Reading the video\'s code',
  list_files: 'Looking through the project\'s files',
  make_voice: 'Making the voiceover',
  render_draft: 'Rendering a draft',
  render_final: 'Rendering the final video',
  look_at_frames: 'Checking frames of the render',
  run_command: 'Running a command on the project\'s files',
  ask_creator: 'Writing a question for you',
  show_plan: 'Writing the plan',
  deliver_video: 'Delivering the video',
};
export const STEP_WAITING = 'Waiting to start';
export const STEP_STARTING = 'Starting';
export const STEP_WORKING = 'Working on it';
export const STEP_STOPPING = 'Stopping';
export const STEP_REMAKING = 'Making an earlier version again';

/** The name of the last tool the agent called in one entry of the record (an SDK transcript line), or null. */
function lastToolName(entry: unknown): string | null {
  const content = (entry as { message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return null;
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i] as { type?: unknown; name?: unknown } | null;
    if (b && b.type === 'tool_use' && typeof b.name === 'string') return b.name.replace(/^mcp__[A-Za-z0-9_-]+__/, '');
  }
  return null;
}

/**
 * The step of the creator's project while work is under way (queued or running); null when nothing is. Checks the
 * project is theirs ('not_found' otherwise).
 */
export async function currentStep(db: Db | pg.Pool, input: { projectId: string; creatorId: string }): Promise<string | null> {
  await assertOwner(db, input.projectId, input.creatorId);
  const p = (await db.query(`select status from public.projects where id = $1`, [input.projectId])).rows[0];
  if (p.status !== 'queued' && p.status !== 'running') return null;
  const turn = (await db.query(
    `select t.id, t.runner_input_kind, t.session_mark, exists (select 1 from public.project_stop_requests s where s.turn_id = t.id) as stopping
       from public.project_turns t where t.project_id = $1 and t.ended_at is null`,
    [input.projectId],
  )).rows[0];
  if (!turn) return p.status === 'queued' ? STEP_WAITING : STEP_STARTING;
  if (turn.stopping) return STEP_STOPPING;
  if (turn.runner_input_kind === 'remake') return STEP_REMAKING;
  const { rows } = await db.query(
    `select entry from public.project_session_entries
      where project_id = $1 and seq > $2 and entry->>'type' = 'assistant'
      order by seq desc limit 20`,
    [input.projectId, turn.session_mark],
  );
  for (const r of rows) {
    const name = lastToolName(r.entry);
    if (name !== null) return stepLabel(name);
  }
  return STEP_STARTING;
}

/**
 * The fixed label for a tool's name: one of STEP_LABELS' own entries, else STEP_WORKING. Never a value inherited from
 * Object.prototype (a tool named `__proto__`, `constructor` or `toString` would otherwise read as an object or a function).
 */
function stepLabel(name: string): string {
  if (!Object.prototype.hasOwnProperty.call(STEP_LABELS, name)) return STEP_WORKING;
  const label = STEP_LABELS[name];
  return typeof label === 'string' ? label : STEP_WORKING;
}
