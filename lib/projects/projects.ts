// The creator's and the team's side of a project: create one, add a reference picture, send an input
// (screened, stored, queued), read the project's state, and, for the team, the crash list and the refund.
// The worker's side (claiming a project and running a turn) is worker.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { balance, refund, type Written } from '../credits';
import { readProjectSetting, type Env } from './config';
import { atomically, int, isUuid, raiseAlert, type Db, type Tx } from './db';
import { ProjectsError } from './errors';
import { fitWithin, imageInfo, MAX_DECODE_PIXELS, pictureStructureFault, type ImageInfo, type ImageShrinker } from './media';
import { keys, type ProjectStore } from './store';
import { sha256, type ManifestEntry } from './workspace';
import type { FrameMark, ProjectStatus, SendInput, Wants } from './types';

// ---------------------------------------------------------------------------------------------------
// Screening (REQ-PROD-68)
// ---------------------------------------------------------------------------------------------------

export interface ScreeningRequest {
  projectId: string;
  creatorId: string;
  inputId: string;
  /** Every piece of text the creator sent with this input (the message, each mark's note). */
  texts: string[];
  /** The reference pictures the input cites, as local files. */
  images: { id: string; path: string }[];
}

/** What screening decided. `reason` is one line, shown to the creator. */
export type ScreeningVerdict = { allowed: true; reason?: string } | { allowed: false; reason: string };

/**
 * Screening could not decide: the provider failed or its answer could not be read (twice), or the creator's balance
 * ran out under it. NOT a refusal: the input waits, and (unless `no_credits`) the team is alerted.
 */
export class ScreeningUnavailable extends Error {
  constructor(message: string, readonly code: 'failed' | 'no_credits' = 'failed') { super(message); this.name = 'ScreeningUnavailable'; }
}

/**
 * One cheap model call that refuses harmful content only; brands, films and other named things are allowed.
 * The real one is lib/screening's GatewayScreener. Its call is charged to the creator as a `screening` entry naming
 * the project, whatever it decides: that is the screener's own business (lib/screening charges through the gateway's
 * charger), not the control plane's. Throws (ScreeningUnavailable, or anything) when it cannot decide.
 */
export interface Screener {
  screen(req: ScreeningRequest): Promise<ScreeningVerdict>;
}

// ---------------------------------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------------------------------

export async function createProject(db: Db, input: { creatorId: string; title?: string }): Promise<{ projectId: string }> {
  if (!isUuid(input.creatorId)) throw new ProjectsError('creatorId must be a UUID', 'invalid');
  const { rows } = await db.query(`insert into public.projects (creator_id, title) values ($1, $2) returning id`, [input.creatorId, input.title ?? null]);
  return { projectId: rows[0].id };
}

interface ProjectRow {
  id: string;
  creator_id: string;
  status: ProjectStatus;
  work_input_id: string | null;
  session_id: string | null;
  /** REQ-TECH-74 / R-9: a message being screened now holds the project (sendInput), until `sending_until`. */
  sending_input_id: string | null;
  sending_held: boolean;
}

/**
 * The creator's project, its row locked. Another creator's project, one that does not exist, and one marked deleted
 * (REQ-PROD-78) are all 'not_found', alike.
 */
async function lockProject(tx: Tx, projectId: string, creatorId: string): Promise<ProjectRow> {
  if (!isUuid(projectId) || !isUuid(creatorId)) throw new ProjectsError('projectId and creatorId must be UUIDs', 'invalid');
  const { rows } = await tx.query(
    `select id, creator_id, status, work_input_id, session_id, deleted_at, sending_input_id,
            (sending_input_id is not null and sending_until > now()) as sending_held
       from public.projects where id = $1 for update`,
    [projectId],
  );
  if (!rows.length || rows[0].creator_id !== creatorId || rows[0].deleted_at !== null) throw new ProjectsError('no such project for this creator', 'not_found');
  return rows[0];
}

/**
 * How long a message being screened holds its project (sendInput) before the hold lapses by itself: longer than a
 * screening may take (the web server gives the screening service 180 s), so it lapses only after a server died mid-send.
 */
export const SEND_HOLD_SECONDS = 600;

/** REQ-PROD-74 / R-9: what a creator is told when a message is refused because the agent is busy. Nothing is charged. */
export const BUSY_MESSAGE = 'The agent is busy with your last message. Wait for it to finish, or stop the work first.';

/** Refuses (as busy) while another message of the creator's is being screened for this project. */
function notHeld(p: ProjectRow): void {
  if (p.sending_held) throw new ProjectsError(BUSY_MESSAGE, 'not_allowed');
}

// ---------------------------------------------------------------------------------------------------
// Reference pictures (REQ-PROD-69)
// ---------------------------------------------------------------------------------------------------

export interface AddReferenceDeps {
  db: pg.Pool;
  store: ProjectStore;
  shrinker: ImageShrinker;
  env?: Env;
  /** Where pictures are reduced; a fresh folder under the system's temporary folder if not given. */
  scratchDir?: string;
}

/**
 * Stores a reference picture, reduced on arrival to at most REFERENCE_MAX_PIXELS; refused if the project
 * already keeps REFERENCE_MAX_COUNT, or if it is not a PNG, JPEG, GIF or WebP. A GIF or WebP that needs
 * reducing is stored as a PNG.
 */
export async function addReference(
  deps: AddReferenceDeps,
  input: { projectId: string; creatorId: string; bytes: Buffer },
): Promise<{ referenceId: string; width: number; height: number; originalWidth: number; originalHeight: number; reduced: boolean }> {
  const env = deps.env ?? process.env;
  const maxPixels = readProjectSetting('REFERENCE_MAX_PIXELS', env);
  const maxCount = readProjectSetting('REFERENCE_MAX_COUNT', env);
  const info = imageInfo(input.bytes);
  if (!info) throw new ProjectsError('A reference must be a PNG, JPEG, GIF or WebP picture.', 'refused_file');
  await assertOwner(deps.db, input.projectId, input.creatorId);
  if ((await liveReferenceCount(deps.db, input.projectId)) >= maxCount) {
    throw new ProjectsError(`This project already keeps ${referencePictures(maxCount)}, the most it may (REFERENCE_MAX_COUNT).`, 'limit');
  }

  // Checked before anything decodes it (P3 and the decompression bound of docs/verification/projects-runner-render-2026-12-04.md).
  if (info.width * info.height > MAX_DECODE_PIXELS) {
    throw new ProjectsError(`the picture declares ${info.width} x ${info.height} pixels, more than the ${MAX_DECODE_PIXELS} pixels we read at all. Nothing was stored.`, 'refused_file');
  }
  const fault = pictureStructureFault(input.bytes, info.format);
  if (fault) throw new ProjectsError(`not a well-formed picture (${fault}); nothing was stored`, 'refused_file');

  // P3: the upload's bytes are never stored: the picture is always decoded and encoded again (reduced if it is over
  // REFERENCE_MAX_PIXELS), so only what a decoder could read of it is kept.
  let bytes: Buffer;
  let stored: ImageInfo;
  const target = fitWithin(info.width, info.height, maxPixels);
  const reduced = target.width !== info.width || target.height !== info.height;
  {
    const dir = fs.mkdtempSync(path.join(deps.scratchDir ?? os.tmpdir(), 'vf-ref-'));
    try {
      const format = info.format === 'jpeg' ? 'jpeg' : 'png';
      const src = path.join(dir, `in.${info.format}`);
      const out = path.join(dir, `out.${format === 'jpeg' ? 'jpg' : 'png'}`);
      fs.writeFileSync(src, input.bytes);
      try { await deps.shrinker.shrink(src, out, target, format); } catch (e) {
        throw new ProjectsError(`the picture could not be decoded; nothing was stored (${String((e as Error)?.message ?? e).slice(0, 200)})`, 'refused_file');
      }
      bytes = fs.readFileSync(out);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // Never trust the reducer: read the size again from the result's own header.
    const got = imageInfo(bytes);
    if (!got || got.width * got.height > maxPixels || got.width !== target.width || got.height !== target.height) {
      throw new ProjectsError('the picture as encoded again is not the size asked for, within REFERENCE_MAX_PIXELS; nothing was stored', 'refused_file');
    }
    stored = got;
  }

  const id = randomUUID();
  const ext = stored.format === 'jpeg' ? 'jpg' : stored.format;
  const key = keys.reference(input.projectId, id, ext);
  await deps.store.put(key, { bytes });
  try {
    await atomically(deps.db, async (tx) => {
      await lockProject(tx, input.projectId, input.creatorId);
      // Counted again under the project's lock, so two uploads at once cannot both take the last place.
      if ((await liveReferenceCount(tx, input.projectId)) >= maxCount) {
        throw new ProjectsError(`This project already keeps ${referencePictures(maxCount)}, the most it may (REFERENCE_MAX_COUNT).`, 'limit');
      }
      await tx.query(
        `insert into public.project_files (id, project_id, kind, storage_key, sha256, bytes, width, height, original_width, original_height)
         values ($1, $2, 'reference', $3, $4, $5, $6, $7, $8, $9)`,
        [id, input.projectId, key, sha256(bytes), bytes.length, stored.width, stored.height, info.width, info.height],
      );
    });
  } catch (e) {
    await deps.store.delete(key).catch(() => {});
    throw e;
  }
  return { referenceId: id, width: stored.width, height: stored.height, originalWidth: info.width, originalHeight: info.height, reduced };
}

async function liveReferenceCount(db: Db, projectId: string): Promise<number> {
  const { rows } = await db.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'reference' and deleted_at is null`, [projectId]);
  return rows[0].n;
}

/**
 * The gate of every read and every link (read.ts, projectState, currentStep, the references): the project is the
 * creator's and is not marked deleted (REQ-PROD-78); otherwise 'not_found', the same for every case.
 */
export async function assertOwner(db: Db, projectId: string, creatorId: string): Promise<void> {
  if (!isUuid(projectId) || !isUuid(creatorId)) throw new ProjectsError('projectId and creatorId must be UUIDs', 'invalid');
  const { rows } = await db.query(`select creator_id, deleted_at from public.projects where id = $1`, [projectId]);
  if (!rows.length || rows[0].creator_id !== creatorId || rows[0].deleted_at !== null) throw new ProjectsError('no such project for this creator', 'not_found');
}

// ---------------------------------------------------------------------------------------------------
// Sending (REQ-PROD-65, 66, 67, 68)
// ---------------------------------------------------------------------------------------------------

export interface SendDeps {
  db: pg.Pool;
  store: ProjectStore;
  screener: Screener;
  /** Settings (REFERENCE_* for references). Screening charges itself. */
  env?: Env;
  scratchDir?: string;
}

export type SendResult =
  | { ok: true; inputId: string; status: ProjectStatus }
  | { ok: false; reason: 'refused'; inputId: string; message: string }
  | { ok: false; reason: 'no_credits' }
  | { ok: false; reason: 'screening_failed'; inputId: string };

/**
 * The creator sends something. Checked, screened by one charged model call (a resume carries nothing to
 * screen), stored, and queued for a worker. What screening refuses never reaches the agent; the creator
 * sees why. Nothing is screened or queued when the balance is zero or below (REQ-PROD-62).
 *
 * When: an idea, an answer or notes while the project awaits the creator (or after a failed turn); a resume
 * after a pause for credits or a failed turn. Never while a turn is queued or running, and never while another message of
 * the creator's is being screened for the project: each is refused with BUSY_MESSAGE (or the status's own words) BEFORE
 * any screening request is made, so nothing is charged for it (REQ-PROD-74; docs/DECISIONS-REVIEW.md R-9). The check and
 * the taking of the project for this message are one step under the project's row lock (`sending_input_id`), released
 * when the message is queued, refused or failed, and lapsing by itself after SEND_HOLD_SECONDS.
 */
/**
 * REQ-PROD-79 (decision 121): a blocked creator starts and continues nothing. Checked here, before any screening request
 * (so nothing is charged); the database refuses the queueing anyway (20261205130100_creator_blocks.sql).
 */
async function notBlocked(tx: Tx, creatorId: string): Promise<void> {
  const { rows } = await tx.query(`select action from public.creator_blocks where creator_id = $1 order by id desc limit 1`, [creatorId]);
  if (rows[0]?.action === 'block') throw new ProjectsError(BLOCKED_MESSAGE, 'not_allowed');
}

/** What a blocked creator is told when they try to start or continue work. */
export const BLOCKED_MESSAGE = 'Your account has been paused by our team, so work cannot be started or continued. Please contact us.';

export async function sendInput(deps: SendDeps, input: { projectId: string; creatorId: string; input: SendInput }): Promise<SendResult> {
  const send = normalise(input.input);
  const { projectId, creatorId } = input;
  const inputId = randomUUID();

  // 1. May the creator send this now? If so, the project is taken for this message before anything is screened: a second
  // send meanwhile is refused as busy, with no screening request (R-9). A resume is screened by nothing and takes nothing.
  const pre = await atomically(deps.db, async (tx) => {
    const p = await lockProject(tx, projectId, creatorId);
    allowed(p.status, send.kind);
    notHeld(p);
    await notBlocked(tx, creatorId);
    if ((await balance(tx, creatorId)) <= 0) return { noCredits: true as const };
    const refs = await citedReferences(tx, projectId, send);
    let marksVideoId: string | null = null;
    if (send.kind === 'notes' && send.frameMarks?.length) {
      const v = await tx.query(`select id from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId]);
      if (!v.rows.length) throw new ProjectsError('Marks go on a video, and this project has no video yet.', 'not_allowed');
      marksVideoId = v.rows[0].id;
    }
    if (send.kind !== 'resume') {
      await tx.query(
        `update public.projects set sending_input_id = $2, sending_until = now() + make_interval(secs => $3) where id = $1`,
        [projectId, inputId, SEND_HOLD_SECONDS],
      );
    }
    return { noCredits: false as const, refs, marksVideoId };
  });
  if (pre.noCredits) return { ok: false, reason: 'no_credits' };

  // 2. A resume carries nothing to screen.
  if (send.kind === 'resume') {
    return atomically(deps.db, async (tx) => {
      const p = await lockProject(tx, projectId, creatorId);
      allowed(p.status, 'resume');
      notHeld(p);
      await tx.query(
        `insert into public.project_inputs (id, project_id, creator_id, kind, wants, payload, screening) values ($1, $2, $3, 'resume', null, $4::jsonb, 'not_needed')`,
        [inputId, projectId, creatorId, JSON.stringify({ kind: 'resume' })],
      );
      await tx.query(`update public.projects set status = 'queued', queued_at = now() where id = $1`, [projectId]);
      return { ok: true as const, inputId, status: 'queued' as const };
    });
  }

  // 3. Screening: one model call, charged whatever it decides (REQ-PROD-58, 68), by the screener. The hold taken in 1 is
  // given back however this ends (queued below in the same transaction; otherwise in `finally`).
  try {
    const dir = fs.mkdtempSync(path.join(deps.scratchDir ?? os.tmpdir(), 'vf-screen-'));
    let verdict: Awaited<ReturnType<Screener['screen']>>;
    try {
      const images: { id: string; path: string }[] = [];
      for (const r of pre.refs) {
        const p = path.join(dir, `${r.id}${path.extname(r.storage_key)}`);
        await deps.store.getToFile(r.storage_key, p);
        images.push({ id: r.id, path: p });
      }
      const texts = [send.text, ...(send.kind === 'notes' ? (send.frameMarks ?? []).map((m) => m.note ?? '').filter(Boolean) : [])];
      try {
        verdict = await deps.screener.screen({ projectId, creatorId, inputId, texts, images });
      } catch (e) {
        // Not a refusal: the input waits (stored, not queued); the creator may send it again.
        if (e instanceof ScreeningUnavailable && e.code === 'no_credits') return { ok: false, reason: 'no_credits' };
        await recordInput(deps.db, { inputId, projectId, creatorId, send, screening: 'failed', refusal: null, marksVideoId: pre.marksVideoId });
        await raiseAlert(deps.db, 'screening_failed', { projectId, creatorId, inputId, why: String((e as Error)?.message ?? e).slice(0, 500) });
        return { ok: false, reason: 'screening_failed', inputId };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    if (!verdict.allowed) {
      const message = String(verdict.reason || 'refused').slice(0, 2000);
      await recordInput(deps.db, { inputId, projectId, creatorId, send, screening: 'refused', refusal: message, marksVideoId: pre.marksVideoId });
      return { ok: false, reason: 'refused', inputId, message };
    }

    // 4. Stored, and queued if the project still awaits it. With the hold, no other send can have been queued meanwhile;
    // a remake or a resume cannot either (they respect the hold). Only a hold that lapsed (a send that took longer
    // than SEND_HOLD_SECONDS) can leave this one kept, screened and charged, but not queued, and the caller is told.
    const r = await atomically(deps.db, async (tx) => {
      const p = await lockProject(tx, projectId, creatorId);
      await insertInput(tx, { inputId, projectId, creatorId, send, screening: 'allowed', refusal: null, marksVideoId: pre.marksVideoId });
      try {
        allowed(p.status, send.kind);
      } catch (e) {
        return { stale: e as ProjectsError };
      }
      await tx.query(
        `update public.projects set status = 'queued', queued_at = now(), work_input_id = $2, sending_input_id = null, sending_until = null where id = $1`,
        [projectId, inputId],
      );
      return { stale: null };
    });
    if (r.stale) throw r.stale;
    return { ok: true, inputId, status: 'queued' };
  } finally {
    await deps.db.query(
      `update public.projects set sending_input_id = null, sending_until = null where id = $1 and sending_input_id = $2`,
      [projectId, inputId],
    ).catch(() => {});
  }
}

type Normalised = Exclude<SendInput, { kind: 'resume' }> | { kind: 'resume' };

function normalise(raw: SendInput): Normalised {
  if (!raw || typeof raw !== 'object') throw new ProjectsError('an input must be an object', 'invalid');
  if (raw.kind === 'resume') return { kind: 'resume' };
  if (!['idea', 'answer', 'notes'].includes(raw.kind)) throw new ProjectsError('That kind of message cannot be sent.', 'invalid');
  if (typeof raw.text !== 'string' || !raw.text.trim()) throw new ProjectsError('A message needs text.', 'invalid');
  const wants = raw.wants as Wants;
  if (wants !== 'video' && wants !== 'intermediate') throw new ProjectsError('Say what you want back: the video, or a plan first.', 'invalid');
  const refs = 'referenceIds' in raw && raw.referenceIds !== undefined ? raw.referenceIds : undefined;
  if (refs !== undefined && (!Array.isArray(refs) || refs.some((r) => !isUuid(r)))) throw new ProjectsError('referenceIds must be UUIDs', 'invalid');
  if (raw.kind === 'notes' && raw.frameMarks !== undefined) {
    if (!Array.isArray(raw.frameMarks)) throw new ProjectsError('frameMarks must be a list', 'invalid');
    raw.frameMarks.forEach(checkMark);
  }
  return raw;
}

function checkMark(m: FrameMark, i: number): void {
  const bad = (why: string) => new ProjectsError(`Mark ${i + 1}: ${why}.`, 'invalid');
  if (!m || typeof m !== 'object') throw bad('it is not a mark');
  if (typeof m.seconds !== 'number' || !Number.isFinite(m.seconds) || m.seconds < 0) throw bad('its time must be a point in the video');
  if (m.verdict !== 'good' && m.verdict !== 'bad') throw bad('it must say good or bad');
  if (m.note !== undefined && typeof m.note !== 'string') throw bad('its note must be text');
  if (m.referenceId !== undefined && !isUuid(m.referenceId)) throw bad('referenceId must be a UUID');
  if (m.region !== undefined) {
    // A region is given as fractions of the picture: 0 to 1 from its left and top edges.
    const { x, y, w, h } = m.region ?? ({} as Record<string, number>);
    const fin = [x, y, w, h].every((v) => typeof v === 'number' && Number.isFinite(v));
    if (!fin || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1 || y + h > 1) throw bad('its area must lie within the picture');
  }
}

/** What cannot be done, in the creator's words, by kind of send (allowed()'s refusal). */
const REFUSED_SEND: Readonly<Record<string, string>> = {
  idea: 'A new idea cannot be sent',
  answer: 'An answer cannot be sent',
  notes: 'Notes cannot be sent',
  resume: 'The work cannot be resumed',
  remake: 'An earlier version cannot be made again',
};
/** Why not, by the project's status. */
const WHILE_STATUS: Readonly<Record<ProjectStatus, string>> = {
  queued: 'while the work is waiting to start',
  running: 'while the agent is working',
  paused_no_credits: 'while the work is paused for credits. Add credits, then resume it',
  awaiting_input: 'now: it is not paused and did not fail',
  failed: 'now',
};

/** "1 reference picture", "5 reference pictures". */
function referencePictures(n: number): string {
  return `${n} reference ${n === 1 ? 'picture' : 'pictures'}`;
}

function allowed(status: ProjectStatus, kind: string): void {
  const ok = kind === 'resume' ? status === 'paused_no_credits' || status === 'failed' : status === 'awaiting_input' || status === 'failed';
  if (ok) return;
  const what = Object.prototype.hasOwnProperty.call(REFUSED_SEND, kind) ? REFUSED_SEND[kind] : 'That cannot be done';
  const why = Object.prototype.hasOwnProperty.call(WHILE_STATUS, status) ? WHILE_STATUS[status] : 'now';
  throw new ProjectsError(`${what} ${why}.`, 'not_allowed');
}

async function citedReferences(tx: Tx, projectId: string, send: Normalised): Promise<{ id: string; storage_key: string }[]> {
  const ids = new Set<string>();
  if (send.kind === 'idea' || send.kind === 'notes') for (const r of send.referenceIds ?? []) ids.add(r);
  if (send.kind === 'notes') for (const m of send.frameMarks ?? []) if (m.referenceId) ids.add(m.referenceId);
  if (!ids.size) return [];
  const { rows } = await tx.query(
    `select id, storage_key from public.project_files where project_id = $1 and kind = 'reference' and deleted_at is null and id = any($2::uuid[])`,
    [projectId, [...ids]],
  );
  if (rows.length !== ids.size) throw new ProjectsError('A reference picture you chose is not one of this project\'s.', 'invalid');
  return rows;
}

interface InputRecord {
  inputId: string;
  projectId: string;
  creatorId: string;
  send: Normalised;
  screening: 'allowed' | 'refused' | 'failed';
  refusal: string | null;
  marksVideoId: string | null;
}

async function insertInput(db: Db, r: InputRecord): Promise<void> {
  if (r.send.kind === 'resume') throw new Error('unreachable');
  const { wants, ...payload } = r.send;
  await db.query(
    `insert into public.project_inputs (id, project_id, creator_id, kind, wants, payload, screening, refusal_reason, marks_video_id)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
    [r.inputId, r.projectId, r.creatorId, r.send.kind, wants, JSON.stringify(payload), r.screening, r.refusal, r.marksVideoId],
  );
}

const recordInput = (db: Db, r: InputRecord) => insertInput(db, r);

// ---------------------------------------------------------------------------------------------------
// The project's state, for the creator (REQ-PROD-63, 65)
// ---------------------------------------------------------------------------------------------------

export type CreatorAction = 'send_idea' | 'send_answer' | 'send_notes' | 'mark_frames' | 'add_reference' | 'add_credits' | 'resume' | 'wait';

export interface ProjectState {
  projectId: string;
  status: ProjectStatus;
  /** What the agent last showed, or why the work stopped. */
  lastOutcome:
    | null
    | { kind: 'question'; text: string }
    | { kind: 'intermediate'; title: string; markdown: string }
    | { kind: 'video'; summary: string }
    | { kind: 'paused_no_credits'; message: string }
    | { kind: 'failed'; message: string }
    /** REQ-PROD-74: the creator stopped the last turn; the project waits for them. */
    | { kind: 'stopped'; message: string };
  /** The creator's last input, if screening refused it, and why. */
  lastRefusal: { inputId: string; reason: string } | null;
  latestVideo: { fileId: string; storageKey: string; bytes: number; codeVersion: number | null } | null;
  latestCodeVersion: number | null;
  references: { id: string; width: number; height: number }[];
  balanceMicroCredits: number;
  mayDo: CreatorAction[];
}

export const PAUSED_MESSAGE = 'Your credit balance has run out, so the work is paused and saved. Add credits to carry on from where it stopped.';
/** REQ-PROD-74: what a turn the creator stopped shows them. */
export const STOPPED_MESSAGE = 'You stopped the work. What was made so far is saved. Send a message to carry on, or ask for something else.';

export async function projectState(db: Db, input: { projectId: string; creatorId: string }): Promise<ProjectState> {
  await assertOwner(db, input.projectId, input.creatorId);
  const p = (await db.query(`select id, status from public.projects where id = $1`, [input.projectId])).rows[0];
  const turn = (await db.query(
    `select outcome, outcome_detail, ended_at from public.project_turns where project_id = $1 and ended_at is not null and outcome not in ('crashed', 'handed_over')
      order by ended_at desc, started_at desc limit 1`,
    [input.projectId],
  )).rows[0];
  const lastInput = (await db.query(
    `select id, screening, refusal_reason, created_at from public.project_inputs where project_id = $1 order by created_at desc limit 1`,
    [input.projectId],
  )).rows[0];
  const video = (await db.query(
    `select id, storage_key, bytes, code_version from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`,
    [input.projectId],
  )).rows[0];
  const version = (await db.query(`select max(version) as v from public.project_code_versions where project_id = $1`, [input.projectId])).rows[0].v;
  const refs = (await db.query(
    `select id, width, height from public.project_files where project_id = $1 and kind = 'reference' and deleted_at is null order by created_at`,
    [input.projectId],
  )).rows;
  const bal = await balance(db, input.creatorId);

  let lastOutcome: ProjectState['lastOutcome'] = null;
  if (p.status === 'paused_no_credits') lastOutcome = { kind: 'paused_no_credits', message: PAUSED_MESSAGE };
  else if (turn) {
    const d = turn.outcome_detail ?? {};
    if (turn.outcome === 'question') lastOutcome = { kind: 'question', text: d.text };
    else if (turn.outcome === 'intermediate') lastOutcome = { kind: 'intermediate', title: d.title, markdown: d.markdown };
    else if (turn.outcome === 'video') lastOutcome = { kind: 'video', summary: d.summary };
    else if (turn.outcome === 'failed') lastOutcome = { kind: 'failed', message: d.message };
    else if (turn.outcome === 'stopped') lastOutcome = { kind: 'stopped', message: d.message ?? STOPPED_MESSAGE };
    else if (turn.outcome === 'out_of_credits') lastOutcome = { kind: 'paused_no_credits', message: PAUSED_MESSAGE };
  }
  const lastRefusal =
    lastInput && lastInput.screening === 'refused' && (!turn || lastInput.created_at > turn.ended_at)
      ? { inputId: lastInput.id, reason: lastInput.refusal_reason }
      : null;

  const mayDo: CreatorAction[] = [];
  const status = p.status as ProjectStatus;
  if (status === 'queued' || status === 'running') mayDo.push('wait');
  if (status === 'awaiting_input' || status === 'failed') {
    mayDo.push('send_idea', 'send_answer', 'send_notes', 'add_reference');
    if (video) mayDo.push('mark_frames');
  }
  // A pause may come from a step priced beforehand that the balance did not cover (a renderer block), so
  // the balance can be above zero while paused: adding credits is always offered, resuming when above zero.
  if (status === 'paused_no_credits') mayDo.push('add_credits');
  if ((status === 'failed' || status === 'paused_no_credits') && bal > 0) mayDo.push('resume');
  if (bal <= 0) mayDo.splice(0, mayDo.length, ...mayDo.filter((a) => a === 'wait'), 'add_credits');

  return {
    projectId: p.id,
    status,
    lastOutcome,
    lastRefusal,
    latestVideo: video ? { fileId: video.id, storageKey: video.storage_key, bytes: int(video.bytes), codeVersion: video.code_version } : null,
    latestCodeVersion: version === null ? null : Number(version),
    references: refs.map((r) => ({ id: r.id, width: r.width, height: r.height })),
    balanceMicroCredits: bal,
    mayDo,
  };
}

// ---------------------------------------------------------------------------------------------------
// Stopping the work (REQ-PROD-74)
// ---------------------------------------------------------------------------------------------------

export type StopResult = { ok: true; stopping: 'running' | 'queued' } | { ok: false; reason: 'nothing_to_stop' };

/**
 * The creator stops the work on their project.
 * - Queued (no worker has it yet): it is taken off the queue at once; the project waits for the creator; nothing ran.
 * - Running: the request is recorded for the running turn; the worker holding it sees it within about a second
 *   (STOP_POLL_MS) and aborts the turn: what was charged stays charged (nothing is returned), the files are saved as at
 *   any stop, the turn is recorded as `stopped` (not a fault: nothing is raised to the team), and the project waits for
 *   the creator, who may send something new in the same conversation. If the worker died meanwhile, the next claim
 *   closes that turn as crashed (as any crash) and does not carry on.
 * - Anything else: nothing to stop.
 */
export async function requestStop(db: pg.Pool, input: { projectId: string; creatorId: string }): Promise<StopResult> {
  return atomically(db, async (tx) => {
    const p = await lockProject(tx, input.projectId, input.creatorId);
    if (p.status === 'queued') {
      await tx.query(`update public.projects set status = 'awaiting_input', work_input_id = null where id = $1`, [p.id]);
      return { ok: true as const, stopping: 'queued' as const };
    }
    if (p.status === 'running') {
      const t = (await tx.query(`select id from public.project_turns where project_id = $1 and ended_at is null`, [p.id])).rows[0];
      if (!t) return { ok: false as const, reason: 'nothing_to_stop' as const };
      await tx.query(
        `insert into public.project_stop_requests (project_id, turn_id, creator_id) values ($1, $2, $3) on conflict (turn_id) do nothing`,
        [p.id, t.id, input.creatorId],
      );
      return { ok: true as const, stopping: 'running' as const };
    }
    return { ok: false as const, reason: 'nothing_to_stop' as const };
  });
}

// ---------------------------------------------------------------------------------------------------
// Making an earlier version again (REQ-PROD-69, REQ-PROD-75)
// ---------------------------------------------------------------------------------------------------

export type RemakeResult =
  | { ok: true; inputId: string; status: 'queued' }
  | { ok: false; reason: 'no_credits' | 'not_remakeable' | 'already_latest' };

/**
 * "An earlier version can be made again from its code, at the price of a render" (REQ-PROD-69). Queues a remake of
 * `version` (an input of kind `remake`, not screened: it carries nothing the creator wrote). A worker renders that
 * version's saved code with the render tool, exactly as its video was rendered then, charged as a render (kind
 * `renderer`, by the render tool), and makes the result the latest video (the previous one is not kept). A render of that
 * version already paid for and still kept (its undelivered final) is delivered instead: nothing is rendered or charged.
 * The agent is not asked and its conversation does not change; no new code version is made.
 *
 * Allowed when a new message is (the project waits for the creator, or its last turn failed), with a balance above
 * zero. Refused: a version that was never rendered as a video (`not_remakeable`), the version the latest video already
 * is (`already_latest`).
 */
export async function requestRemake(deps: { db: pg.Pool }, input: { projectId: string; creatorId: string; version: number }): Promise<RemakeResult> {
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new ProjectsError('The version must be a whole number, 1 or more.', 'invalid');
  return atomically(deps.db, async (tx) => {
    const p = await lockProject(tx, input.projectId, input.creatorId);
    allowed(p.status, 'remake');
    notHeld(p);
    await notBlocked(tx, input.creatorId);
    if ((await balance(tx, input.creatorId)) <= 0) return { ok: false as const, reason: 'no_credits' as const };
    const rendered = (await tx.query(
      `select 1 from public.project_files where project_id = $1 and kind in ('video', 'final_render') and code_version = $2 and render_request is not null limit 1`,
      [p.id, input.version],
    )).rows.length > 0;
    const exists = (await tx.query(`select 1 from public.project_code_versions where project_id = $1 and version = $2`, [p.id, input.version])).rows.length > 0;
    if (!rendered || !exists) return { ok: false as const, reason: 'not_remakeable' as const };
    const live = (await tx.query(`select code_version from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [p.id])).rows[0];
    if (live && live.code_version === input.version) return { ok: false as const, reason: 'already_latest' as const };
    const inputId = randomUUID();
    await tx.query(
      `insert into public.project_inputs (id, project_id, creator_id, kind, wants, payload, screening) values ($1, $2, $3, 'remake', null, $4::jsonb, 'not_needed')`,
      [inputId, p.id, input.creatorId, JSON.stringify({ version: input.version })],
    );
    await tx.query(`update public.projects set status = 'queued', queued_at = now(), work_input_id = $2 where id = $1`, [p.id, inputId]);
    return { ok: true as const, inputId, status: 'queued' as const };
  });
}

/** Which versions of the project can be made again (REQ-PROD-75): those once rendered as a video, newest first. */
export async function remakeableVersions(db: Db, input: { projectId: string; creatorId: string }): Promise<number[]> {
  await assertOwner(db, input.projectId, input.creatorId);
  const { rows } = await db.query(
    `select distinct code_version as v from public.project_files
      where project_id = $1 and kind in ('video', 'final_render') and code_version is not null and render_request is not null order by 1 desc`,
    [input.projectId],
  );
  return rows.map((r) => Number(r.v));
}

/** A version's files, as recorded (for restoring an earlier version, REQ-PROD-69). */
export async function codeVersion(db: Db, projectId: string, version: number): Promise<{ version: number; manifest: ManifestEntry[] } | null> {
  const { rows } = await db.query(`select version, manifest from public.project_code_versions where project_id = $1 and version = $2`, [projectId, version]);
  return rows.length ? { version: rows[0].version, manifest: rows[0].manifest } : null;
}

// ---------------------------------------------------------------------------------------------------
// The team: crash reports and refunds (REQ-PROD-64)
// ---------------------------------------------------------------------------------------------------

export interface CrashReport {
  turnId: string;
  projectId: string;
  creatorId: string;
  worker: string;
  startedAt: Date;
  endedAt: Date;
  savePoints: number;
  /** What the creator was charged during the whole turn: provider cost and credits. */
  turnCostUsdMicros: number;
  turnMicroCredits: number;
  /** What the creator was charged after the turn's last save: the work that was lost. */
  lostCostUsdMicros: number;
  lostMicroCredits: number;
  refund: { entryId: number; microCredits: number; givenBy: string; reason: string } | null;
}

export async function crashReports(db: Db, opts: { since?: Date; projectId?: string } = {}): Promise<CrashReport[]> {
  const { rows } = await db.query(
    `select t.*, e.id as refund_id, e.micro_credits as refund_micro_credits, e.refund_by, e.refund_reason
       from public.project_turns t
       left join public.credit_entries e on e.idempotency_key = 'crash_refund:' || t.id::text
      where t.outcome = 'crashed' and ($1::timestamptz is null or t.ended_at >= $1) and ($2::uuid is null or t.project_id = $2)
      order by t.ended_at`,
    [opts.since ?? null, opts.projectId ?? null],
  );
  return rows.map((r) => ({
    turnId: r.id,
    projectId: r.project_id,
    creatorId: r.creator_id,
    worker: r.worker,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    savePoints: r.save_points,
    turnCostUsdMicros: int(r.cost_usd_micros),
    turnMicroCredits: int(r.micro_credits),
    lostCostUsdMicros: int(r.lost_cost_usd_micros),
    lostMicroCredits: int(r.lost_micro_credits),
    refund: r.refund_id ? { entryId: int(r.refund_id), microCredits: int(r.refund_micro_credits), givenBy: r.refund_by, reason: r.refund_reason } : null,
  }));
}

/**
 * The team gives back credits for a crashed turn: one `refund` entry on the creator's balance, naming the
 * project, recording who and why (lib/credits' refund). By default, what the lost work cost the creator;
 * the team may give another amount. Once per crashed turn: a second call returns the first refund.
 */
export async function refundCrash(db: Db, input: { turnId: string; givenBy: string; reason: string; microCredits?: number }): Promise<Written> {
  if (!isUuid(input.turnId)) throw new ProjectsError('turnId must be a UUID', 'invalid');
  const { rows } = await db.query(`select project_id, creator_id, outcome, lost_micro_credits from public.project_turns where id = $1`, [input.turnId]);
  if (!rows.length || rows[0].outcome !== 'crashed') throw new ProjectsError('no crashed turn with that id', 'not_found');
  const amount = input.microCredits ?? int(rows[0].lost_micro_credits);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new ProjectsError('the refund must be a positive number of millionths of a credit (the lost work cost nothing; give an amount)', 'invalid');
  }
  return refund(db, {
    creatorId: rows[0].creator_id,
    projectId: rows[0].project_id,
    microCredits: amount,
    givenBy: input.givenBy,
    reason: input.reason,
    idempotencyKey: `crash_refund:${input.turnId}`,
  });
}
