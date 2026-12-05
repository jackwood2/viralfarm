// The worker (REQ-PROD-63 to 67, REQ-TECH-74 to 76): claims a project with work waiting, runs one turn of
// the agent through the Runner, keeps what the turn leaves that is to be kept, and records the outcome.
//
// - A claim is one short transaction; the lease (projects.lease_expires_at), not a held lock, marks the
//   project as taken, and is renewed while the turn runs. Every write the worker makes afterwards carries
//   the fence and token it claimed with and is refused unless they are still the project's and the lease
//   has not run out; on a refused renewal the runner's signal is aborted and nothing more is written.
// - A project whose lease ran out while a turn was open was being worked on by a worker that died: the next
//   claim closes that turn as `crashed`, with what the creator was charged during it and after its last
//   save, raises it to the team (an `alerts` row, kind project_turn_crashed), and goes on from the last save
//   in the same conversation (REQ-PROD-64, REQ-TECH-75).
// - Before a turn: the latest saved version of the code and voice audio is put into a fresh workspace, with
//   the cited reference pictures and the frames at the creator's marks. During it, at each save point the
//   runner reports, and when it stops: the code is copied out as a new version (workspace.ts). After it, the
//   workspace is deleted.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { balance } from '../credits';
import { copyOutLimits, readProjectSetting, type Env } from './config';
import { readWorkerRunSettings, type WorkerRunSettings } from './concurrency';
import { creatorBlock } from './creator-text';
import { atomically, int, raiseAlert, type Tx } from './db';
import { STOPPED_MESSAGE } from './projects';
import { ProjectsError } from './errors';
import { filmFileRefusal, filmRulesText } from './film-rules';
import type { FrameExtractor } from './media';
import { sessionResumable } from './sessions';
import { isMissingObject, keys, type ProjectStore } from './store';
import { copyOut, filmFilesNow, restoreVersion, takeVideo, type CopyOut, type ManifestEntry } from './workspace';
import {
  WORKSPACE,
  type CommandRecord,
  type CommandSessionFactory,
  type TurnCommandSession,
  type CreatorInput,
  type FrameMark,
  type MarkedVideo,
  type Runner,
  type RunTurnInput,
  type RunTurnResult,
  type SessionRecordStore,
  type RenderArgs,
  type ToolOutput,
  type TurnHooks,
  type TurnOutcome,
  type VersionRenderer,
  type Wants,
} from './types';

/** What a turn ends with: the runner's outcome, or `stopped` (the creator stopped it, REQ-PROD-74). */
type RecordedOutcome = TurnOutcome | { kind: 'stopped' };

/** How often a running turn looks for the creator's stop request (REQ-PROD-74: the work stops promptly). */
export const STOP_POLL_MS = 1000;

export interface ProjectWorkerOptions {
  pool: pg.Pool;
  store: ProjectStore;
  runner: Runner;
  /** The conversation's record (the same store the runner mirrors the SDK's transcript to). */
  sessions: SessionRecordStore;
  /** A folder on this machine for the turns' workspaces; each turn's is deleted when it ends. */
  workRoot: string;
  workerId: string;
  /** Takes the frames at the creator's marks out of the latest video (REQ-PROD-67). */
  frames: FrameExtractor;
  env?: Env;
  log?: (entry: Record<string, unknown>) => void;
  /** Claim only this creator's projects (a host serving one customer, e.g. tools/studio). Default: every creator's. */
  creatorId?: string;
  /**
   * REQ-PROD-72 / REQ-TECH-79: the agent's command container, one per turn (lib/commands' commandSessions). Absent (the
   * default): the agent is not offered run_command. The worker closes the turn's session however the turn ends.
   */
  commands?: CommandSessionFactory | null;
  /**
   * REQ-PROD-69: the render tool, to make an earlier version again (requestRemake). lib/runner's Renderer (the same the
   * agent's tools use). Absent: a remake fails on our side (raised to the team).
   */
  renderer?: VersionRenderer | null;
  /** How often a running turn looks for a stop request; STOP_POLL_MS when not given (tests pass less). */
  stopPollMs?: number;
}

export type RunOnceResult =
  | { ran: false; crashed: string[] }
  | {
      ran: true;
      projectId: string;
      turnId: string;
      /**
       * The outcome recorded; `paused_before_run` when the balance was already at zero; `lease_lost` when nothing was
       * recorded; `stopped` when the creator stopped the turn (also a dead worker's turn the creator had asked to stop).
       */
      outcome: RecordedOutcome['kind'] | 'paused_before_run' | 'lease_lost' | 'handed_over';
      /** Turns of dead workers closed as crashed by this claim. */
      crashed: string[];
    };

interface Claim {
  projectId: string;
  creatorId: string;
  turnId: string;
  fence: number;
  token: string;
  workInput: { id: string; kind: CreatorInput['kind']; wants: Wants | null; payload: Record<string, unknown>; marksVideoId: string | null };
  sessionId: string | null;
  runnerInput: CreatorInput;
  /** REQ-TECH-75: set when a new conversation replaces one that could not be resumed. */
  recap: string | null;
  freshAfterLoss: boolean;
  /** REQ-PROD-69: a remake of this version (no agent, no conversation), or null for an agent turn. */
  remake: { version: number } | null;
}

/** What one turn's tools reported making (REQ-TECH-74), and the voice files the turn started with. */
interface Provenance {
  videos: Set<string>;
  voice: Set<string>;
  /** P1: the last final the render tool reported at renders/final.mp4 (or the one restored), and the one kept in storage. */
  final: { sha256: string; bytes: number } | null;
  keptFinal: string | null;
  /**
   * P5-2: the film (code and voice, as a save would copy it out) when the render tool reported that final: the final is
   * kept only at a save whose film is this one, under that save's code version. Null: the film could not be saved then.
   */
  finalFilm: string | null;
  /** REQ-PROD-69: what each video the render tool reported (by sha256) was rendered from, to record with it. */
  renders: Map<string, RenderArgs>;
}

/** What a turn handed over at a normal stop of the worker shows the creator (its outcome `handed_over`). */
export const HANDED_OVER_MESSAGE = 'The work went on with another of our workers, from where it was saved.';

/** Where the render tool writes a final, relative to the workspace (lib/runner's VIDEO_NAMES.final). */
const FINAL_PATH = `${WORKSPACE.renders}/final.mp4`;

export class ProjectWorker {
  private readonly env: Env;
  private readonly leaseMs: number;
  /** WORKER_MAX_TURNS, CREATOR_MAX_RUNNING_TURNS, SESSION_RECORD_FLUSH_MS (./concurrency.ts; chaos findings 2 and 3). */
  private readonly run: WorkerRunSettings;
  constructor(private readonly o: ProjectWorkerOptions) {
    this.env = o.env ?? process.env;
    this.leaseMs = readProjectSetting('PROJECT_LEASE_MS', this.env);
    this.run = readWorkerRunSettings(this.env);
    copyOutLimits(this.env); // every setting checked before any work is claimed
    fs.mkdirSync(o.workRoot, { recursive: true });
  }

  private log(entry: Record<string, unknown>) {
    this.o.log?.({ worker: this.o.workerId, ...entry });
  }

  private draining = false;
  /**
   * The worker is stopping (tools/worker/run-worker.ts on SIGTERM): each running turn is stopped right after its NEXT
   * save point and handed over (handOver): nothing after that save is lost, so nothing is done or charged again, and
   * another worker carries the same conversation on at once. Stop claiming new work with the loop's own signal.
   */
  drain(): void {
    this.draining = true;
  }

  /** Turns this worker is running now (loop). */
  private readonly running = new Set<Promise<unknown>>();
  /** How many turns this worker runs now. */
  get turnsRunning(): number { return this.running.size; }

  /**
   * Runs until the signal is aborted: claims work while it has room for another turn (WORKER_MAX_TURNS turns at once,
   * each on its own; chaos finding 3: one turn at a time let two hung projects of ONE creator hold every worker), and
   * otherwise pauses idleMs. A claim that fails (the database away) is tried again after a growing pause, up to 10 s;
   * nothing ends the loop but the signal. Resolves once the signal is aborted AND every turn it started has ended.
   */
  async loop(opts: { signal: AbortSignal; idleMs: number }): Promise<void> {
    let failures = 0;
    const aborted = new Promise((r) => opts.signal.addEventListener('abort', r, { once: true }));
    while (!opts.signal.aborted) {
      if (this.running.size >= this.run.maxTurns) {
        await Promise.race([...this.running, aborted]);
        continue;
      }
      let claimed: Awaited<ReturnType<ProjectWorker['claim']>>;
      try {
        claimed = await this.claim();
        if (failures) this.log({ event: 'worker.claims_again', afterFailures: failures });
        failures = 0;
      } catch (e) {
        failures += 1;
        this.log({ event: 'worker.error', error: String((e as Error)?.message ?? e), failures });
        await sleep(Math.min(10_000, opts.idleMs * 2 ** Math.min(failures, 8)), opts.signal);
        continue;
      }
      if (!claimed) { await sleep(opts.idleMs, opts.signal); continue; }
      if (!('claim' in claimed)) continue; // paused before running, or a dead worker's stopped turn closed: look again
      const c = claimed.claim;
      const t = this.runTurn(c).catch((e) => { this.log({ event: 'worker.turn_error', projectId: c.projectId, turnId: c.turnId, error: String((e as Error)?.message ?? e) }); });
      this.running.add(t);
      void t.finally(() => this.running.delete(t));
    }
    await Promise.allSettled([...this.running]);
  }

  /** Claims one project with work waiting and runs one turn of it. */
  async runOnce(): Promise<RunOnceResult> {
    const claimed = await this.claim();
    if (!claimed) return { ran: false, crashed: [] };
    if ('paused' in claimed) return { ran: true, projectId: claimed.projectId, turnId: claimed.turnId, outcome: 'paused_before_run', crashed: claimed.crashed };
    if ('stoppedAfterCrash' in claimed) return { ran: true, projectId: claimed.projectId, turnId: claimed.turnId, outcome: 'stopped', crashed: claimed.crashed };
    const outcome = await this.runTurn(claimed.claim);
    return { ran: true, projectId: claimed.claim.projectId, turnId: claimed.claim.turnId, outcome, crashed: claimed.crashed };
  }

  // -------------------------------------------------------------------------------------------------
  // The claim
  // -------------------------------------------------------------------------------------------------

  private async claim(): Promise<
    | null
    | { claim: Claim; crashed: string[] }
    | { paused: true; projectId: string; turnId: string; crashed: string[] }
    | { stoppedAfterCrash: true; projectId: string; turnId: string; crashed: string[] }
  > {
    return atomically(this.o.pool, async (tx) => {
      const { rows } = await tx.query(
        `select id, creator_id, status, work_input_id, session_id, fence, lease_holder, deleted_at from public.projects
          where ((status = 'queued' and deleted_at is null
                  and (select count(*) from public.projects r
                        where r.creator_id = projects.creator_id and r.status = 'running' and r.lease_expires_at > now()) < $2
                  -- REQ-PROD-79: a blocked creator's queued work is never claimed (the database refuses it too:
                  -- 20261205130100_creator_blocks.sql); skipped here so it never holds up the queue.
                  and coalesce((select b.action from public.creator_blocks b where b.creator_id = projects.creator_id
                                 order by b.id desc limit 1), 'unblock') <> 'block')
                 or (status = 'running' and lease_expires_at < now()))
            and ($1::uuid is null or creator_id = $1)
          order by queued_at nulls last, updated_at
          limit 1 for update skip locked`,
        [this.o.creatorId ?? null, this.run.creatorMaxRunningTurns],
      );
      if (!rows.length) return null;
      const p = rows[0];
      const crashed: string[] = [];
      // Chaos finding 3: at most CREATOR_MAX_RUNNING_TURNS turns of one creator at once, across every worker. The creator's
      // claims take turns under a lock of the creator's own (two workers claiming for one creator at the same instant
      // cannot both pass the count). A dead worker's project (status running) is always taken up, to close its turn.
      if (p.status === 'queued') {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended('viralfarm.creator_turns:' || $1::text, 0))`, [p.creator_id]);
        const n = int((await tx.query(
          `select count(*) as n from public.projects where creator_id = $1 and id <> $2 and status = 'running' and lease_expires_at > now()`,
          [p.creator_id, p.id],
        )).rows[0].n);
        if (n >= this.run.creatorMaxRunningTurns) return null;
      }
      if (p.status === 'running') {
        const t = await this.closeCrashedTurn(tx, p.id, p.lease_holder);
        if (t) crashed.push(t);
        // REQ-PROD-74: the creator asked to stop the turn whose worker died: the work does not go on; the project waits
        // for them (closed as crashed above, raised and costed as any crash).
        // REQ-PROD-78: a project deleted while its worker was dead is the same: its turn is closed (as any crash) and it
        // is not worked on again.
        if (p.deleted_at !== null || (t && (await tx.query(`select 1 from public.project_stop_requests where turn_id = $1`, [t])).rows.length)) {
          await tx.query(
            `update public.projects set status = 'awaiting_input', work_input_id = null, lease_token = null, lease_holder = null, lease_expires_at = null where id = $1`,
            [p.id],
          );
          this.log({ event: 'turn.stopped_after_crash', projectId: p.id, turnId: t });
          return { stoppedAfterCrash: true as const, projectId: p.id, turnId: t ?? '', crashed };
        }
      }

      const wi = (await tx.query(`select id, kind, wants, payload, marks_video_id, delivered from public.project_inputs where id = $1`, [p.work_input_id])).rows[0];
      const workInput = { id: wi.id, kind: wi.kind, wants: wi.wants, payload: wi.payload, marksVideoId: wi.marks_video_id };
      const creditMark = int((await tx.query(`select coalesce(max(id), 0) as m from public.credit_entries`)).rows[0].m);
      const sessionMark = int((await tx.query(`select coalesce(max(seq), 0) as m from public.project_session_entries where project_id = $1`, [p.id])).rows[0].m);
      const turnId = randomUUID();

      // REQ-PROD-62 / 63: no model call is sent at zero; the work pauses before it starts.
      if ((await balance(tx, p.creator_id)) <= 0) {
        await tx.query(
          `insert into public.project_turns (id, project_id, creator_id, input_id, fence, worker, runner_input_kind, credit_mark, session_mark,
                                             ended_at, outcome, outcome_detail, cost_usd_micros, micro_credits)
           values ($1, $2, $3, $4, $5, $6, 'none', $7, $8, now(), 'out_of_credits', '{}'::jsonb, 0, 0)`,
          [turnId, p.id, p.creator_id, wi.id, int(p.fence), this.o.workerId, creditMark, sessionMark],
        );
        await tx.query(
          `update public.projects set status = 'paused_no_credits', lease_token = null, lease_holder = null, lease_expires_at = null where id = $1`,
          [p.id],
        );
        this.log({ event: 'turn.paused_before_run', projectId: p.id, turnId });
        return { paused: true as const, projectId: p.id, turnId, crashed };
      }

      // REQ-PROD-69: a remake renders an earlier version with the render tool; the agent and its conversation are not
      // involved.
      const remake = wi.kind === 'remake' ? { version: int(wi.payload?.version) } : null;
      let sessionId: string | null = null;
      let freshAfterLoss = false;
      let runnerInput: CreatorInput = { kind: 'resume' };
      let recapText: string | null = null;
      if (!remake) {
      // The conversation: the session of the record's latest entry (it may have begun in a turn that crashed
      // before returning its id), else the project's.
      const latest = (await tx.query(
        `select session_id from public.project_session_entries where project_id = $1 order by seq desc limit 1`,
        [p.id],
      )).rows[0]?.session_id as string | undefined;
      const candidate = latest ?? p.session_id ?? null;
      if (candidate) {
        const r = await sessionResumable(this.o.pool, this.o.sessions, p.id, candidate);
        if (r.resumable) sessionId = candidate;
        else {
          freshAfterLoss = true;
          await raiseAlert(tx, 'session_record_unresumable', { projectId: p.id, sessionId: candidate, why: r.why });
          this.log({ event: 'session.unresumable', projectId: p.id, sessionId: candidate, why: r.why });
        }
      }
      if (sessionId) runnerInput = wi.delivered ? { kind: 'resume' } : contractInput(workInput);
      else {
        // A new conversation: given the input itself (the old one may have seen it, the new one has not), and,
        // after a lost one, a recap of what happened before.
        runnerInput = contractInput(workInput);
        if (freshAfterLoss) recapText = await recap(tx, p.id, wi.id);
      }
      }

      const fence = int(p.fence) + 1;
      const token = randomUUID();
      await tx.query(
        `update public.projects set status = 'running', fence = $2, lease_token = $3, lease_holder = $4,
                lease_expires_at = now() + ($5::double precision / 1000) * interval '1 second', session_id = coalesce($6, session_id)
          where id = $1`,
        [p.id, fence, token, this.o.workerId, this.leaseMs, sessionId],
      );
      await tx.query(
        `insert into public.project_turns (id, project_id, creator_id, input_id, fence, worker, runner_input_kind, session_id_in, fresh_after_loss,
                                           credit_mark, session_mark)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [turnId, p.id, p.creator_id, wi.id, fence, this.o.workerId, remake ? 'remake' : runnerInput.kind, sessionId, freshAfterLoss, creditMark, sessionMark],
      );
      this.log({ event: 'turn.claimed', projectId: p.id, turnId, fence, sessionId, input: remake ? 'remake' : runnerInput.kind, freshAfterLoss });
      return {
        claim: { projectId: p.id, creatorId: p.creator_id, turnId, fence, token, workInput, sessionId, runnerInput, recap: recapText, freshAfterLoss, remake },
        crashed,
      };
    });
  }

  /**
   * drain(): the turn stopped right after a save point is closed and its project queued again, in one transaction fenced
   * on this claim (nothing is written if the lease was lost). The turn is closed with its own outcome, `handed_over`
   * (supabase/migrations/20261205110100_turn_handed_over.sql; docs/DECISIONS-REVIEW.md R-7): not a crash, so it is in no
   * crash report and no refund is offered for it; nothing is raised; it records what it was charged, and nothing as lost
   * (it stopped at a save point: nothing after it is done or charged again). The creator is told only that the work went
   * on. The input counts as delivered if the conversation's record grew, so the next turn resumes it. A project deleted
   * meanwhile (REQ-PROD-78) is not queued again: it waits, and nobody carries it on.
   */
  private async handOver(c: Claim): Promise<'handed_over' | 'lease_lost'> {
    const r = await atomically(this.o.pool, async (tx) => {
      const p = await tx.query(
        `select 1 from public.projects where id = $1 and fence = $2 and lease_token = $3 and status = 'running' and lease_expires_at > now() for update`,
        [c.projectId, c.fence, c.token],
      );
      if (!p.rows.length) return 'lease_lost' as const;
      const t = (await tx.query(`select * from public.project_turns where id = $1 and ended_at is null for update`, [c.turnId])).rows[0];
      if (!t) return 'lease_lost' as const;
      const cost = await chargedSince(tx, c.projectId, int(t.credit_mark));
      const grew = (await tx.query(`select exists (select 1 from public.project_session_entries where project_id = $1 and seq > $2 and entry->>'type' = 'user') as g`, [c.projectId, int(t.session_mark)])).rows[0].g;
      if (grew) await tx.query(`update public.project_inputs set delivered = true where id = $1 and not delivered`, [t.input_id]);
      await tx.query(
        `update public.project_turns set ended_at = now(), outcome = 'handed_over', ours = true,
                outcome_detail = $2::jsonb, internal_reason = $3,
                cost_usd_micros = $4, micro_credits = $5
          where id = $1`,
        [
          t.id,
          JSON.stringify({ message: HANDED_OVER_MESSAGE }),
          `handed over at a save point: worker ${this.o.workerId} was stopping`,
          cost.usd, cost.credits,
        ],
      );
      await tx.query(
        `update public.projects set status = case when deleted_at is null then 'queued' else 'awaiting_input' end,
                work_input_id = case when deleted_at is null then work_input_id end,
                lease_token = null, lease_holder = null, lease_expires_at = null where id = $1`,
        [c.projectId],
      );
      return 'handed_over' as const;
    });
    this.log({ event: r === 'handed_over' ? 'turn.handed_over' : 'lease.lost', projectId: c.projectId, turnId: c.turnId });
    return r;
  }

  /** Closes the open turn of a project whose worker stopped renewing its lease, as crashed, and reports it. */
  private async closeCrashedTurn(tx: Tx, projectId: string, holder: string | null): Promise<string | null> {
    const t = (await tx.query(`select * from public.project_turns where project_id = $1 and ended_at is null for update`, [projectId])).rows[0];
    if (!t) return null;
    const cost = await chargedSince(tx, projectId, int(t.credit_mark));
    const lost = await chargedSince(tx, projectId, int(t.last_save_credit_mark ?? t.credit_mark));
    // Did the input reach the conversation before the worker died? If the record holds a message of the creator's
    // side (an entry of type `user`: the input itself, or a tool result, which comes after it) written during the turn,
    // yes: the next turn then resumes rather than sending it again. Chaos finding 2: "the record grew" was not enough;
    // a record that grew only by entries the SDK writes before the message (or one with a hole) was taken as delivered
    // and the resumed agent never saw the creator's idea.
    const grew = (await tx.query(`select exists (select 1 from public.project_session_entries where project_id = $1 and seq > $2 and entry->>'type' = 'user') as g`, [projectId, int(t.session_mark)])).rows[0].g;
    if (grew) await tx.query(`update public.project_inputs set delivered = true where id = $1 and not delivered`, [t.input_id]);
    await tx.query(
      `update public.project_turns set ended_at = now(), outcome = 'crashed', ours = true,
              outcome_detail = $2::jsonb, internal_reason = $3,
              cost_usd_micros = $4, micro_credits = $5, lost_cost_usd_micros = $6, lost_micro_credits = $7
        where id = $1`,
      [
        t.id,
        JSON.stringify({ message: 'The work was interrupted on our side and carried on from the last save.' }),
        `the lease of worker ${holder ?? t.worker} ran out while the turn was open`,
        cost.usd, cost.credits, lost.usd, lost.credits,
      ],
    );
    await raiseAlert(tx, 'project_turn_crashed', {
      projectId, turnId: t.id, creatorId: t.creator_id, worker: t.worker, savePoints: t.save_points,
      providerCostUsdMicros: cost.usd, microCredits: cost.credits,
      lostProviderCostUsdMicros: lost.usd, lostMicroCredits: lost.credits,
    });
    this.log({ event: 'turn.crashed', projectId, turnId: t.id, deadWorker: t.worker, cost, lost });
    return t.id;
  }

  // -------------------------------------------------------------------------------------------------
  // The turn
  // -------------------------------------------------------------------------------------------------

  private async runTurn(c: Claim): Promise<RecordedOutcome['kind'] | 'lease_lost' | 'handed_over'> {
    const dir = path.join(path.resolve(this.o.workRoot), c.projectId, c.turnId);
    const ws = path.join(dir, 'workspace');
    const scratch = path.join(dir, 'scratch');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(scratch, { recursive: true });

    const abort = new AbortController();
    let lost = false;
    const renew = async () => {
      if (lost) return;
      try {
        const r = await this.o.pool.query(
          `update public.projects set lease_expires_at = now() + ($4::double precision / 1000) * interval '1 second'
            where id = $1 and fence = $2 and lease_token = $3 and status = 'running' and lease_expires_at > now() returning 1`,
          [c.projectId, c.fence, c.token, this.leaseMs],
        );
        if (!r.rows.length) {
          lost = true;
          abort.abort(new ProjectsError('the worker lost the project\'s lease', 'lease_lost'));
          this.log({ event: 'lease.lost', projectId: c.projectId, turnId: c.turnId });
        }
      } catch (e) {
        this.log({ event: 'lease.renew_failed', projectId: c.projectId, error: String((e as Error)?.message ?? e) });
      }
    };
    const timer = setInterval(() => void renew(), Math.max(10, Math.floor(this.leaseMs / 3)));
    // REQ-PROD-74: the creator's stop request (requestStop) aborts the turn's signal: the runner winds down (lib/runner
    // ends the run credential at once), the files are saved as at any stop, and the turn is recorded as `stopped`.
    let stopped = false;
    const checkStop = async () => {
      if (stopped || lost) return;
      try {
        const r = await this.o.pool.query(`select 1 from public.project_stop_requests where turn_id = $1`, [c.turnId]);
        if (r.rows.length && !stopped) {
          stopped = true;
          abort.abort(new ProjectsError('the creator stopped the work', 'stopped'));
          this.log({ event: 'turn.stop_seen', projectId: c.projectId, turnId: c.turnId });
        }
      } catch (e) {
        this.log({ event: 'stop.check_failed', projectId: c.projectId, error: errText(e) });
      }
    };
    const stopTimer = setInterval(() => void checkStop(), Math.max(10, this.o.stopPollMs ?? STOP_POLL_MS));
    let commands: TurnCommandSession | null = null;
    // drain(): stopped right after a save point, to be handed over.
    let handedOver = false;

    try {
      if (c.remake) return await this.remake(c, ws, scratch, abort.signal, () => lost, () => stopped);
      let prepared: { references: { id: string; path: string }[]; marked: MarkedVideo | null; restoredVoice: Set<string>; restoredFinal: { sha256: string; bytes: number; render: RenderArgs | null } | null };
      try {
        prepared = await this.prepare(c, ws, scratch);
      } catch (e) {
        return await this.finish(c, ws, scratch, null, { kind: 'failed', reason: `the workspace could not be prepared: ${errText(e)}`, ours: true }, () => lost, { videos: new Set(), voice: new Set(), final: null, keptFinal: null, finalFilm: null, renders: new Map() });
      }
      // REQ-TECH-74: what the turn's tools made. Voice restored from the last version counts as the tool's, and so does
      // a final restored from storage (P1): both were made by the tools in an earlier turn and checked by hash.
      const made: Provenance = { videos: new Set(), voice: new Set(prepared.restoredVoice), final: prepared.restoredFinal, keptFinal: prepared.restoredFinal?.sha256 ?? null, finalFilm: null, renders: new Map() };
      if (prepared.restoredFinal) {
        made.videos.add(prepared.restoredFinal.sha256);
        if (prepared.restoredFinal.render) made.renders.set(prepared.restoredFinal.sha256, prepared.restoredFinal.render);
      }
      const hooks: TurnHooks = {
        onSavePoint: async (label: string) => {
          if (lost) throw new ProjectsError('the worker lost the project\'s lease; nothing was saved', 'lease_lost');
          await this.save(c, ws, label, made);
          if (this.draining && !stopped && !lost && !handedOver) {
            handedOver = true;
            abort.abort(new ProjectsError('the worker is stopping: the turn is handed over at this save point', 'handed_over'));
            this.log({ event: 'turn.handing_over', projectId: c.projectId, turnId: c.turnId, at: label });
          }
        },
        onToolOutput: async (o: ToolOutput) => {
          if (lost) throw new ProjectsError('the worker lost the project\'s lease', 'lease_lost');
          if (!o || !/^[0-9a-f]{64}$/.test(o.sha256)) throw new ProjectsError('a tool output needs its sha256', 'invalid');
          if (o.kind === 'video') {
            made.videos.add(o.sha256);
            const asked = renderArgsOf(o.render);
            if (asked) made.renders.set(o.sha256, asked);
            if (o.path === FINAL_PATH) {
              made.final = { sha256: o.sha256, bytes: o.bytes };
              // P5-2: the film this final was rendered from, read now (the render has just ended), not at the save
              // that keeps it: that save may come after the agent changed the film (render_final's own save failed).
              made.finalFilm = filmKey(copyOut(ws, copyOutLimits(this.env), (sha) => made.voice.has(sha)));
            }
          } else if (o.kind === 'voice_audio' || o.kind === 'voice_words') made.voice.add(o.sha256);
          else throw new ProjectsError(`unknown tool output kind ${String((o as { kind?: unknown }).kind)}`, 'invalid');
          this.log({ event: 'tool_output', projectId: c.projectId, turnId: c.turnId, kind: o.kind, path: o.path, bytes: o.bytes });
        },
        // P2: the save's own rule, with this project's limits, asked before the file is written.
        checkWrite: (p: string, bytes: number): string | null => {
          const limits = copyOutLimits(this.env);
          const prefix = `${WORKSPACE.code}/`;
          if (!p.startsWith(prefix)) return `not under ${prefix}; allowed: ${filmRulesText(limits)}`;
          const rel = p.slice(prefix.length);
          const why = filmFileRefusal(rel, bytes, limits, filmFilesNow(ws, rel));
          return why ? `${why}; allowed: ${filmRulesText(limits)}` : null;
        },
      };
      // REQ-TECH-79: the turn's command session (its container starts at the agent's first command). Closed below once the
      // runner returns, and in the finally whatever happens; it closes itself when `abort` fires (a lost lease).
      if (this.o.commands) {
        try {
          commands = this.o.commands({
            projectId: c.projectId, creatorId: c.creatorId, turnId: c.turnId, workspaceDir: ws, scratchDir: scratch, signal: abort.signal,
            record: (r) => this.recordCommand(c, r),
            log: (e) => this.log(e),
          });
        } catch (e) {
          return await this.finish(c, ws, scratch, null, { kind: 'failed', reason: `the command tool could not be set up: ${errText(e)}`, ours: true }, () => lost, made);
        }
      }
      // A stop asked for while the workspace was prepared: the runner is not started.
      await checkStop();
      const run = (sessionId: string | null, recapText: string | null, input: CreatorInput): Promise<RunTurnResult> => {
        const turnInput: RunTurnInput = {
          projectId: c.projectId,
          creatorId: c.creatorId,
          turnId: c.turnId,
          sessionId,
          input,
          recap: recapText,
          marked: input.kind === 'notes' ? prepared.marked : null,
          workspaceDir: ws,
          references: prepared.references,
          signal: abort.signal,
          restoredFinal: prepared.restoredFinal ? FINAL_PATH : null,
          // only when commands are on: a turn without them is given exactly what it was before
          ...(commands ? { commands } : {}),
        };
        return this.o.runner.runTurn(turnInput, hooks);
      };
      let result: RunTurnResult | null = null;
      let outcome: RecordedOutcome;
      try {
        if (stopped) throw new ProjectsError('stopped before the runner started', 'stopped');
        result = await run(c.sessionId, c.recap, c.runnerInput);
        outcome = result.outcome;
        if (outcome.kind === 'resume_failed' && c.sessionId && !lost && !stopped && !handedOver) {
          // REQ-TECH-75: the runner could not resume the conversation; a new one starts at once, from the saved
          // files, told what was being done.
          await raiseAlert(this.o.pool, 'session_record_unresumable', { projectId: c.projectId, sessionId: c.sessionId, turnId: c.turnId, why: outcome.reason.slice(0, 500), seenBy: 'runner' });
          this.log({ event: 'session.unresumable', projectId: c.projectId, sessionId: c.sessionId, why: outcome.reason, seenBy: 'runner' });
          const recapText = await recap(this.o.pool, c.projectId, c.workInput.id);
          await this.o.pool.query(`update public.project_turns set fresh_after_loss = true where id = $1 and ended_at is null`, [c.turnId]);
          result = await run(null, recapText, contractInput(c.workInput));
          outcome = result.outcome;
        }
        if (outcome.kind === 'resume_failed') outcome = { kind: 'failed', reason: `resume_failed: ${outcome.reason}`, ours: true };
      } catch (e) {
        outcome = { kind: 'failed', reason: `the runner threw: ${errText(e)}`, ours: true };
      }
      // Chaos finding 2: the conversation's record is written in order; what the database has not taken yet is waited for
      // (SESSION_RECORD_FLUSH_MS), else given up and the record marked incomplete (the next turn starts from a recap). A
      // worker that lost the lease writes nothing more to it: another worker owns the record now.
      if (lost) this.o.sessions.drop?.(c.projectId, 'the lease was lost');
      else await this.o.sessions.flush?.(c.projectId, this.run.recordFlushMs);
      if (handedOver && !stopped && !lost) {
        await commands?.close('the worker is stopping');
        return await this.handOver(c);
      }
      // REQ-PROD-74: a turn the creator stopped is recorded as stopped, not failed. What the runner showed anyway (a
      // question, a plan, a video, a pause for credits) is kept: the work had ended by itself.
      if (stopped && outcome.kind === 'failed') outcome = { kind: 'stopped' };
      // The container goes before the turn's cost is summed (finish): its last block is charged by then.
      await commands?.close('the turn ended');
      if (lost) return 'lease_lost';
      return await this.finish(c, ws, scratch, result, outcome, () => lost, made);
    } finally {
      clearInterval(timer);
      clearInterval(stopTimer);
      if (commands) await commands.close('the turn is cleaned up');
      // R2: a workspace the agent filled oddly must not make the turn throw after its outcome is recorded.
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); } catch (e) {
        this.log({ event: 'workspace.cleanup_failed', projectId: c.projectId, turnId: c.turnId, error: errText(e) });
      }
    }
  }

  /** The latest saved version, the cited references and the frames at the marks, into the workspace. */
  private async prepare(c: Claim, ws: string, scratch: string) {
    const v = (await this.o.pool.query(
      `select version, manifest from public.project_code_versions where project_id = $1 order by version desc limit 1`,
      [c.projectId],
    )).rows[0];
    if (v) await restoreVersion(this.o.store, c.projectId, v.manifest as ManifestEntry[], ws);
    const restoredVoice = new Set<string>(v ? (v.manifest as ManifestEntry[]).filter((f) => f.role === 'voice').map((f) => f.sha256) : []);

    // P1: the undelivered final, put back only if the film is the version it was rendered from (else it is stale and
    // would only be refused at delivery; it was dropped when the code changed).
    let restoredFinal: { sha256: string; bytes: number; render: RenderArgs | null } | null = null;
    const fin = (await this.o.pool.query(
      `select id, storage_key, sha256, bytes, code_version, render_request from public.project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`,
      [c.projectId],
    )).rows[0];
    if (fin && v && fin.code_version === v.version) {
      const dest = path.join(ws, ...FINAL_PATH.split('/'));
      // P5-1: a kept final that cannot be put back never stops the turn: the turn goes on without it (the agent renders
      // again). It is dropped (and raised to the team) ONLY when it is known to be lost: its object is missing, or its
      // bytes are not the ones recorded (a different hash, or a different length as the store reports it). A storage
      // error that says neither (a 503, a timeout: it may pass) drops nothing: the paid final stays kept for the next
      // turn (the Verifier's fault in tests/projects-verify6-final.spec.ts).
      let why: string | null = null;
      let skipped: string | null = null;
      try {
        await this.o.store.getToFile(fin.storage_key, dest);
        if (hashFile(dest) !== fin.sha256) why = 'its stored bytes are not the ones recorded';
      } catch (e) {
        if (isMissingObject(e)) why = 'its object is missing from storage';
        else {
          try {
            const size = await this.o.store.size(fin.storage_key);
            if (size !== int(fin.bytes)) why = `its stored length is ${size} bytes, not the ${int(fin.bytes)} recorded`;
            else skipped = errText(e);
          } catch (e2) {
            if (isMissingObject(e2)) why = 'its object is missing from storage';
            else skipped = `${errText(e)}; ${errText(e2)}`;
          }
        }
      }
      if (why) {
        fs.rmSync(dest, { force: true });
        await this.dropLostFinal(c, fin, why);
      } else if (skipped) {
        fs.rmSync(dest, { force: true });
        this.log({ event: 'final.restore_skipped', projectId: c.projectId, turnId: c.turnId, fileId: fin.id, why: `a storage error that may pass: ${skipped}` });
      } else restoredFinal = { sha256: fin.sha256, bytes: int(fin.bytes), render: renderArgsOf(fin.render_request) };
    }

    const payload = c.workInput.payload as { referenceIds?: string[]; frameMarks?: FrameMark[] };
    const ids = new Set<string>([...(payload.referenceIds ?? []), ...(payload.frameMarks ?? []).flatMap((m) => (m.referenceId ? [m.referenceId] : []))]);
    const references: { id: string; path: string }[] = [];
    if (ids.size) {
      const { rows } = await this.o.pool.query(
        `select id, storage_key from public.project_files where project_id = $1 and kind = 'reference' and id = any($2::uuid[]) order by created_at`,
        [c.projectId, [...ids]],
      );
      fs.mkdirSync(path.join(ws, WORKSPACE.references), { recursive: true });
      for (const r of rows) {
        const p = path.join(ws, WORKSPACE.references, `${r.id}${path.extname(r.storage_key)}`);
        await this.o.store.getToFile(r.storage_key, p);
        references.push({ id: r.id, path: p });
      }
    }

    let marked: MarkedVideo | null = null;
    const marks = payload.frameMarks ?? [];
    if (marks.length && c.workInput.marksVideoId) {
      const video = (await this.o.pool.query(`select storage_key, code_version from public.project_files where id = $1`, [c.workInput.marksVideoId])).rows[0];
      if (!video) throw new ProjectsError('the video the marks were made on is not recorded', 'not_found');
      const local = path.join(scratch, 'marked.mp4');
      await this.o.store.getToFile(video.storage_key, local);
      fs.mkdirSync(path.join(ws, WORKSPACE.frames), { recursive: true });
      const frames: MarkedVideo['frames'] = [];
      for (let i = 0; i < marks.length; i++) {
        const out = path.join(ws, WORKSPACE.frames, `mark-${i}.png`);
        await this.o.frames.frameAt(local, marks[i].seconds, out);
        frames.push({ markIndex: i, seconds: marks[i].seconds, path: out });
      }
      fs.rmSync(local, { force: true });
      marked = { fileId: c.workInput.marksVideoId, codeVersion: video.code_version ?? null, frames };
    }
    return { references, marked, restoredVoice, restoredFinal };
  }

  /**
   * A save: the workspace's code and voice audio copied out, a new version recorded if anything changed.
   * Fenced: refused (lease_lost) if the project is no longer this claim's.
   */
  private async save(c: Claim, ws: string, label: string, made: Provenance): Promise<{ version: number | null; skipped: { path: string; why: string }[]; refused: string | null }> {
    const out = copyOut(ws, copyOutLimits(this.env), (sha) => made.voice.has(sha));
    if (out.skipped.length || out.refused) this.log({ event: 'save.skipped', projectId: c.projectId, turnId: c.turnId, label, skipped: out.skipped, refused: out.refused });
    // Objects first (content-addressed, so a repeat is harmless), then the record, under the claim.
    for (const f of out.files) {
      const key = f.role === 'code' ? keys.codeBlob(c.projectId, f.sha256) : keys.voiceBlob(c.projectId, f.sha256);
      if (!(await this.o.store.has(key))) await this.o.store.put(key, { bytes: f.data });
    }
    // P1: a final the render tool reported and that is not kept yet: copied out (checked against the reported hash) so a
    // pause or a crash before delivery does not make the creator pay for it again.
    let final: { fileId: string; key: string; sha256: string; bytes: number } | null = null;
    // P5-2: only at a save whose film is the one the final was rendered from, so its code version is that film's.
    const filmChanged = made.final !== null && made.keptFinal !== made.final.sha256 && (made.finalFilm === null || filmKey(out) !== made.finalFilm);
    if (filmChanged) this.log({ event: 'final.not_kept', projectId: c.projectId, turnId: c.turnId, label, why: 'the film changed since the final was rendered (or could not be saved)' });
    if (made.final && made.keptFinal !== made.final.sha256 && !filmChanged) {
      const scratch = path.join(path.dirname(ws), 'scratch');
      try {
        const copy = takeVideo(ws, FINAL_PATH, copyOutLimits(this.env).videoMaxBytes, scratch);
        try {
          if (copy.sha256 === made.final.sha256) {
            const fileId = randomUUID();
            final = { fileId, key: keys.finalRender(c.projectId, fileId), sha256: copy.sha256, bytes: copy.bytes };
            await this.o.store.put(final.key, { path: copy.file });
          } else this.log({ event: 'final.not_kept', projectId: c.projectId, turnId: c.turnId, why: 'its bytes are not the ones the render tool reported' });
        } finally {
          fs.rmSync(copy.file, { force: true });
        }
      } catch (e) {
        if (final) await this.o.store.delete(final.key).catch(() => {});
        final = null;
        this.log({ event: 'final.not_kept', projectId: c.projectId, turnId: c.turnId, why: errText(e) });
      }
    }
    let dropped: { id: string; storage_key: string }[] = [];
    const version = await atomically(this.o.pool, async (tx) => {
      await this.assertClaim(tx, c);
      let v: number | null = null;
      if (!out.refused) {
        for (const f of out.files) {
          const kind = f.role === 'code' ? 'code_blob' : 'voice_blob';
          const key = f.role === 'code' ? keys.codeBlob(c.projectId, f.sha256) : keys.voiceBlob(c.projectId, f.sha256);
          await tx.query(
            `insert into public.project_files (project_id, kind, storage_key, sha256, bytes, turn_id) values ($1, $2, $3, $4, $5, $6)
             on conflict (project_id, kind, sha256) where kind in ('code_blob', 'voice_blob') do nothing`,
            [c.projectId, kind, key, f.sha256, f.bytes, c.turnId],
          );
        }
        const manifest: ManifestEntry[] = out.files.map(({ path: p, sha256, bytes, role }) => ({ path: p, sha256, bytes, role }));
        const last = (await tx.query(`select version, manifest from public.project_code_versions where project_id = $1 order by version desc limit 1`, [c.projectId])).rows[0];
        const same = last && sameManifest(last.manifest as ManifestEntry[], manifest);
        if (manifest.length && !same) {
          v = (last?.version ?? 0) + 1;
          await tx.query(
            `insert into public.project_code_versions (project_id, version, turn_id, label, manifest, file_count, total_bytes) values ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
            [c.projectId, v, c.turnId, label.slice(0, 200), JSON.stringify(manifest), manifest.length, manifest.reduce((s, f) => s + f.bytes, 0)],
          );
        } else if (last) v = last.version;
      }
      if (final) {
        // the newest final replaces an older undelivered one
        dropped = (await tx.query(
          `update public.project_files set deleted_at = now() where project_id = $1 and kind = 'final_render' and deleted_at is null returning id, storage_key`,
          [c.projectId],
        )).rows;
        await tx.query(
          `insert into public.project_files (id, project_id, kind, storage_key, sha256, bytes, code_version, turn_id, render_request)
           values ($1, $2, 'final_render', $3, $4, $5, $6, $7, $8::jsonb)`,
          [final.fileId, c.projectId, final.key, final.sha256, final.bytes, v, c.turnId, jsonOrNull(made.renders.get(final.sha256))],
        );
      } else if (v !== null) {
        // the film changed since the kept final was rendered: it can no longer be delivered as it is
        dropped = (await tx.query(
          `update public.project_files set deleted_at = now() where project_id = $1 and kind = 'final_render' and deleted_at is null
              and code_version is distinct from $2 returning id, storage_key`,
          [c.projectId, v],
        )).rows;
      }
      const mark = int((await tx.query(`select coalesce(max(id), 0) as m from public.credit_entries`)).rows[0].m);
      await tx.query(
        `update public.project_turns set save_points = save_points + 1, last_save_at = now(), last_save_credit_mark = $2 where id = $1`,
        [c.turnId, mark],
      );
      return v;
    }).catch(async (e) => {
      if (final) await this.o.store.delete(final.key).catch(() => {});
      throw e;
    });
    if (final) made.keptFinal = final.sha256;
    for (const f of dropped) await this.purge(f.id, f.storage_key);
    this.log({ event: 'save', projectId: c.projectId, turnId: c.turnId, label, version, ...(final ? { finalKept: final.fileId } : {}) });
    return { version, skipped: out.skipped, refused: out.refused };
  }

  /**
   * P5-1: a kept final that could not be restored is dropped (the row marked deleted under the claim, then its object
   * removed) and raised once (`kept_final_lost`). A failure to drop it (the database away) is logged and the turn goes
   * on without it; the next turn tries again. Only a lost lease stops the turn.
   */
  private async dropLostFinal(c: Claim, fin: { id: string; storage_key: string; code_version: number | null }, why: string): Promise<void> {
    this.log({ event: 'final.lost', projectId: c.projectId, turnId: c.turnId, fileId: fin.id, why });
    try {
      const dropped = await atomically(this.o.pool, async (tx) => {
        await this.assertClaim(tx, c);
        const r = await tx.query(`update public.project_files set deleted_at = now() where id = $1 and deleted_at is null returning id`, [fin.id]);
        if (r.rows.length) {
          await raiseAlert(tx, 'kept_final_lost', {
            projectId: c.projectId, creatorId: c.creatorId, turnId: c.turnId, fileId: fin.id, codeVersion: fin.code_version, why: why.slice(0, 500),
          });
        }
        return r.rows.length > 0;
      });
      if (dropped) await this.purge(fin.id, fin.storage_key);
    } catch (e) {
      if ((e as ProjectsError).code === 'lease_lost') throw e;
      this.log({ event: 'final.drop_failed', projectId: c.projectId, turnId: c.turnId, fileId: fin.id, error: errText(e) });
    }
  }

  /**
   * REQ-TECH-79: one command's record (what was run, bounded; how long; how it ended), written only while this worker
   * still holds the project (the same fence every other write carries). Telemetry: a failure is the caller's to log.
   */
  private async recordCommand(c: Claim, r: CommandRecord): Promise<void> {
    await this.o.pool.query(
      `insert into public.project_commands (project_id, turn_id, container, seq, command, started_at, duration_ms, ended, exit_code, output_bytes, output_truncated)
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
        where exists (select 1 from public.projects where id = $1 and fence = $12 and lease_token = $13 and status = 'running' and lease_expires_at > now())`,
      [c.projectId, c.turnId, r.container.slice(0, 64), r.seq, r.command, r.startedAt, Math.max(0, Math.round(r.durationMs)), r.ended, r.exitCode, r.outputBytes, r.outputTruncated, c.fence, c.token],
    );
  }

  private async assertClaim(tx: Tx, c: Claim): Promise<void> {
    const { rows } = await tx.query(
      `select 1 from public.projects where id = $1 and fence = $2 and lease_token = $3 and status = 'running' and lease_expires_at > now() for update`,
      [c.projectId, c.fence, c.token],
    );
    if (!rows.length) throw new ProjectsError('the worker no longer holds the project; nothing was written', 'lease_lost');
  }

  /**
   * At the stop: a last save, the video (if any) stored in place of the previous one, the outcome recorded.
   * `remakeOf` (REQ-PROD-69, a remake turn): no save (the workspace holds that earlier version: no new version is made of
   * it), the video recorded under that version, and the kept undelivered final left alone (it is the latest film's),
   * unless it is `reusedFinal`, the final the remake delivered.
   */
  private async finish(
    c: Claim,
    ws: string,
    scratch: string,
    result: RunTurnResult | null,
    outcome: RecordedOutcome,
    isLost: () => boolean,
    made: Provenance,
    opts: { remakeOf?: number; renderRequest?: RenderArgs | null; reusedFinal?: string | null } = {},
  ): Promise<RecordedOutcome['kind'] | 'lease_lost'> {
    const remake = opts.remakeOf !== undefined;
    try {
      if (isLost()) return 'lease_lost';
      let version: number | null = remake ? opts.remakeOf! : null;
      if (!remake) {
        try {
          version = (await this.save(c, ws, 'stop', made)).version;
        } catch (e) {
          if ((e as ProjectsError).code === 'lease_lost') throw e;
          this.log({ event: 'save.failed', projectId: c.projectId, turnId: c.turnId, error: errText(e) });
        }
      }

      let video: { file: string; bytes: number; sha256: string } | null = null;
      if (outcome.kind === 'video') {
        try {
          video = takeVideo(ws, outcome.mp4Path, copyOutLimits(this.env).videoMaxBytes, scratch);
          if (!made.videos.has(video.sha256)) {
            // REQ-TECH-74: a video comes only from ViralFarm's render tool.
            fs.rmSync(video.file, { force: true });
            video = null;
            throw new ProjectsError('the video the outcome names is not one the render tool reported making in this turn', 'refused_file');
          }
        } catch (e) {
          outcome = { kind: 'failed', reason: `the video could not be kept: ${errText(e)}`, ours: true };
        }
      }
      // P4: the video is written under a temporary key, recorded (under the claim) with its final key, then moved there.
      // A worker that lost the project removes its temporary object; one that died leaves it to sweepStrays.
      const fileId = randomUUID();
      const videoKey = keys.video(c.projectId, fileId);
      const incoming = keys.incomingVideo(c.projectId, fileId);
      if (video) await this.o.store.put(incoming, { path: video.file });

      const replaced = await atomically(this.o.pool, async (tx) => {
        await this.assertClaim(tx, c);
        let old: { id: string; storage_key: string }[] = [];
        if (video) {
          // REQ-PROD-69: the latest video only. The previous one is marked deleted in the same transaction
          // as the new one is recorded (the database refuses two live videos), and removed from storage after.
          old = (await tx.query(
            `update public.project_files set deleted_at = now() where project_id = $1 and kind = 'video' and deleted_at is null returning id, storage_key`,
            [c.projectId],
          )).rows;
          await tx.query(
            `insert into public.project_files (id, project_id, kind, storage_key, sha256, bytes, code_version, turn_id, render_request)
             values ($1, $2, 'video', $3, $4, $5, $6, $7, $8::jsonb)`,
            [fileId, c.projectId, videoKey, video.sha256, video.bytes, version, c.turnId, jsonOrNull(opts.renderRequest ?? made.renders.get(video.sha256))],
          );
          // P1: delivered, the kept final is no longer needed (REQ-PROD-69: the latest video only). A remake delivers an
          // earlier version: the latest film's undelivered final stays kept, unless it is the final the remake delivered.
          if (!remake) {
            old.push(...(await tx.query(
              `update public.project_files set deleted_at = now() where project_id = $1 and kind = 'final_render' and deleted_at is null returning id, storage_key`,
              [c.projectId],
            )).rows);
          } else if (opts.reusedFinal) {
            old.push(...(await tx.query(
              `update public.project_files set deleted_at = now() where id = $2 and project_id = $1 and kind = 'final_render' and deleted_at is null returning id, storage_key`,
              [c.projectId, opts.reusedFinal],
            )).rows);
          }
        }
        const t = (await tx.query(`select credit_mark from public.project_turns where id = $1`, [c.turnId])).rows[0];
        const cost = await chargedSince(tx, c.projectId, int(t.credit_mark));
        const shown = shownToCreator(outcome);
        await tx.query(
          `update public.project_turns set ended_at = now(), outcome = $2, outcome_detail = $3::jsonb, ours = $4, internal_reason = $5,
                  session_id_out = $6, cost_usd_micros = $7, micro_credits = $8
            where id = $1`,
          [c.turnId, outcome.kind, JSON.stringify(shown), outcome.kind === 'failed' ? outcome.ours : null,
           outcome.kind === 'failed' ? outcome.reason.slice(0, 4000) : null, result?.sessionId ?? null, cost.usd, cost.credits],
        );
        if (result) await tx.query(`update public.project_inputs set delivered = true where id = $1 and not delivered`, [c.workInput.id]);
        // A stopped turn leaves the project waiting for the creator (REQ-PROD-74): nothing to resume, nothing raised.
        // REQ-PROD-78: a project deleted while this turn ran (its stop was asked with the deletion) only ever waits: it is
        // not paused for credits (the resume sweep would take it) and has no failure to try again.
        const status = outcome.kind === 'out_of_credits' ? 'paused_no_credits' : outcome.kind === 'failed' ? 'failed' : 'awaiting_input';
        await tx.query(
          `update public.projects set status = case when deleted_at is not null then 'awaiting_input' else $2 end,
                  work_input_id = case when $2 = 'awaiting_input' or deleted_at is not null then null else work_input_id end,
                  session_id = coalesce($3, session_id), lease_token = null, lease_holder = null, lease_expires_at = null
            where id = $1`,
          [c.projectId, status, result?.sessionId ?? null],
        );
        if (outcome.kind === 'failed' && outcome.ours) {
          await raiseAlert(tx, 'project_turn_failed', { projectId: c.projectId, turnId: c.turnId, creatorId: c.creatorId, providerCostUsdMicros: cost.usd, microCredits: cost.credits });
        }
        return old;
      }).catch(async (e) => {
        if (video) await this.o.store.delete(incoming).catch((d) => this.log({ event: 'purge.failed', key: incoming, error: errText(d) }));
        throw e;
      });
      if (video) {
        try { await this.o.store.move(incoming, videoKey); } catch (e) {
          this.log({ event: 'video.move_failed', projectId: c.projectId, fileId, error: errText(e) }); // sweepStrays finishes it
        }
      }
      for (const f of replaced) await this.purge(f.id, f.storage_key);
      this.log({ event: 'turn.ended', projectId: c.projectId, turnId: c.turnId, outcome: outcome.kind, version });
      return outcome.kind;
    } catch (e) {
      if ((e as ProjectsError).code === 'lease_lost') return 'lease_lost';
      throw e;
    }
  }

  /**
   * REQ-PROD-69: a remake turn. The version's saved files are put in a fresh workspace and rendered by the render tool
   * with what that version's video was rendered from (project_files.render_request), charged by the render tool as any
   * render (kind `renderer`). The result is the project's latest video, recorded under that version. A render of that
   * version already paid for and still kept is delivered instead, with nothing rendered or charged (paidRenderOf). The
   * agent is not involved: no conversation, no new code version. A stop, a lost lease, a refusal for credits behave as in
   * any turn.
   */
  private async remake(
    c: Claim,
    ws: string,
    scratch: string,
    signal: AbortSignal,
    isLost: () => boolean,
    isStopped: () => boolean,
  ): Promise<RecordedOutcome['kind'] | 'lease_lost'> {
    const n = c.remake!.version;
    const made: Provenance = { videos: new Set(), voice: new Set(), final: null, keptFinal: null, finalFilm: null, renders: new Map() };
    let request: RenderArgs | null = null;
    let reusedFinal: string | null = null;
    let outcome: RecordedOutcome;
    try {
      const v = (await this.o.pool.query(`select manifest from public.project_code_versions where project_id = $1 and version = $2`, [c.projectId, n])).rows[0];
      const fr = (await this.o.pool.query(
        `select render_request from public.project_files where project_id = $1 and kind in ('video', 'final_render') and code_version = $2 and render_request is not null
          order by created_at desc limit 1`,
        [c.projectId, n],
      )).rows[0];
      request = fr ? renderArgsOf(fr.render_request) : null;
      // "The customer never pays twice for one thing": a render of this version already paid for and still kept (the
      // undelivered final, or the latest video itself) is delivered as it is: nothing is rendered or charged.
      const paid = v && request ? await this.paidRenderOf(c, n, ws) : null;
      if (!v || !request) {
        outcome = { kind: 'failed', reason: `Version ${n} cannot be made again: it was never rendered as a video.`, ours: false };
      } else if (paid && 'unreadable' in paid) {
        // A storage error that may pass: rendering again would charge for what is already paid for. Nothing is charged;
        // the creator may ask again (resume).
        outcome = { kind: 'failed', reason: `remake of version ${n}: its paid render could not be read: ${paid.unreadable}`, ours: true };
      } else if (paid) {
        made.videos.add(paid.sha256);
        reusedFinal = paid.finalId;
        outcome = isStopped()
          ? { kind: 'stopped' }
          : { kind: 'video', mp4Path: FINAL_PATH, summary: `Version ${n} is the latest video again. It was already rendered, so nothing was charged.` };
      } else if (!this.o.renderer) {
        outcome = { kind: 'failed', reason: 'remake: this worker has no render tool (ProjectWorkerOptions.renderer)', ours: true };
      } else {
        await restoreVersion(this.o.store, c.projectId, v.manifest as ManifestEntry[], ws);
        if (isStopped()) outcome = { kind: 'stopped' };
        else {
          const r = await this.o.renderer.render({ kind: 'final', projectId: c.projectId, creatorId: c.creatorId, turnId: c.turnId, workspaceDir: ws, ...request, signal });
          if (isLost()) return 'lease_lost';
          if (r.ok) {
            if (!/^[0-9a-f]{64}$/.test(r.sha256)) throw new ProjectsError('the render tool reported no valid hash', 'invalid');
            made.videos.add(r.sha256);
            outcome = { kind: 'video', mp4Path: r.mp4Path, summary: `Version ${n} was made again from its saved code.` };
          } else if (isStopped()) outcome = { kind: 'stopped' };
          else if (r.refused === 'credits') outcome = { kind: 'out_of_credits' };
          else {
            const faults = (r.faults ?? []).map((f) => `${f.check}: ${f.message}`).join('; ');
            outcome = { kind: 'failed', reason: `remake of version ${n}: the render was refused (${r.refused}) ${r.message ?? ''} ${faults}`.trim(), ours: true };
          }
        }
      }
    } catch (e) {
      if (isLost()) return 'lease_lost';
      outcome = isStopped() ? { kind: 'stopped' } : { kind: 'failed', reason: `remake of version ${n}: ${errText(e)}`, ours: true };
    }
    return this.finish(c, ws, scratch, null, outcome, isLost, made, { remakeOf: n, renderRequest: request, reusedFinal });
  }

  /**
   * A render of version `n` already paid for and still kept, put at `renders/final.mp4` in the workspace and checked
   * against its recorded hash: the undelivered final of that version, else the latest video if it is that version.
   * Null when there is none, or when the one kept is known to be lost (missing, or not its recorded bytes or length: a
   * lost final is dropped and raised as at a turn's start, and the version is rendered again). `unreadable` when a
   * storage error says neither (it may pass): the caller then renders nothing.
   */
  private async paidRenderOf(c: Claim, n: number, ws: string): Promise<null | { sha256: string; finalId: string | null } | { unreadable: string }> {
    const { rows } = await this.o.pool.query(
      `select id, kind, storage_key, sha256, bytes, code_version from public.project_files
        where project_id = $1 and kind in ('final_render', 'video') and deleted_at is null and code_version = $2
        order by case kind when 'final_render' then 0 else 1 end limit 1`,
      [c.projectId, n],
    );
    const f = rows[0];
    if (!f) return null;
    const dest = path.join(ws, ...FINAL_PATH.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let why: string | null = null;
    try {
      await this.o.store.getToFile(f.storage_key, dest);
      if (hashFile(dest) !== f.sha256) why = 'its stored bytes are not the ones recorded';
    } catch (e) {
      if (isMissingObject(e)) why = 'its object is missing from storage';
      else {
        try {
          const size = await this.o.store.size(f.storage_key);
          if (size !== int(f.bytes)) why = `its stored length is ${size} bytes, not the ${int(f.bytes)} recorded`;
          else return { unreadable: errText(e) };
        } catch (e2) {
          if (isMissingObject(e2)) why = 'its object is missing from storage';
          else return { unreadable: `${errText(e)}; ${errText(e2)}` };
        }
      }
    }
    if (why) {
      fs.rmSync(dest, { force: true });
      this.log({ event: 'remake.paid_render_lost', projectId: c.projectId, turnId: c.turnId, fileId: f.id, kind: f.kind, why });
      if (f.kind === 'final_render') await this.dropLostFinal(c, f, why);
      return null;
    }
    this.log({ event: 'remake.paid_render_reused', projectId: c.projectId, turnId: c.turnId, fileId: f.id, kind: f.kind });
    return { sha256: f.sha256, finalId: f.kind === 'final_render' ? f.id : null };
  }

  /** Removes a replaced file's object and marks it removed. If this fails, purgeDeleted finds it later. */
  private async purge(fileId: string, key: string): Promise<void> {
    try {
      await this.o.store.delete(key);
      await this.o.pool.query(`update public.project_files set purged_at = now() where id = $1 and purged_at is null`, [fileId]);
    } catch (e) {
      this.log({ event: 'purge.failed', fileId, error: errText(e) });
    }
  }
}

/** Removes from storage every object recorded as no longer kept and not yet removed. For a sweep. */
export async function purgeDeleted(pool: pg.Pool, store: ProjectStore): Promise<number> {
  const { rows } = await pool.query(`select id, storage_key from public.project_files where deleted_at is not null and purged_at is null`);
  for (const r of rows) {
    await store.delete(r.storage_key);
    await pool.query(`update public.project_files set purged_at = now() where id = $1 and purged_at is null`, [r.id]);
  }
  return rows.length;
}

/**
 * P4: removes what a worker that died left in storage, for every project no worker holds: a video written under its
 * temporary key and never recorded (removed), one recorded but not yet moved to its key (moved), and a video or kept
 * final object no row records (removed). Returns what it did. For a sweep, like purgeDeleted; lib/ops' projectsTasks
 * schedules both.
 *
 * Safe against a live worker (P5-3 of docs/verification/fix-rounds-2026-12-04.md): a project is acted on only while the
 * sweep holds its row and it is still free with the fence the sweep first read. Every claim raises the fence, and every
 * write a worker makes (recording a video or a final) needs the row and an unexpired lease; so a worker that claimed the
 * project after the sweep looked is seen (the project is skipped), and none can claim or record it while the sweep acts.
 * An object the sweep cannot act on is reported in `failed` and the sweep goes on.
 */
export async function sweepStrays(
  pool: pg.Pool,
  store: ProjectStore,
): Promise<{ removed: string[]; moved: string[]; skipped: string[]; failed: { key: string; error: string }[] }> {
  const removed: string[] = [];
  const moved: string[] = [];
  const skipped: string[] = [];
  const failed: { key: string; error: string }[] = [];
  const free = `(status <> 'running' or lease_expires_at < now())`;
  const projects = (await pool.query(`select id, fence from public.projects where ${free}`)).rows as { id: string; fence: string | number }[];
  for (const p of projects) {
    const incomingPrefix = `projects/${p.id}/video/incoming`;
    // Listed before the project is held (a listing may be slow); anything put after it is not touched.
    let incoming: string[];
    let others: string[];
    try {
      incoming = await store.list(incomingPrefix);
      others = [...(await store.list(`projects/${p.id}/video`)).filter((k) => !k.startsWith(`${incomingPrefix}/`)), ...(await store.list(`projects/${p.id}/renders`))];
    } catch (e) {
      failed.push({ key: `projects/${p.id}`, error: errText(e) });
      continue;
    }
    if (!incoming.length && !others.length) continue;
    await atomically(pool, async (tx) => {
      const still = await tx.query(`select 1 from public.projects where id = $1 and fence = $2 and ${free} for update`, [p.id, p.fence]);
      if (!still.rows.length) { skipped.push(p.id); return; } // a worker claimed it since: its objects are its own
      const rows = (await tx.query(
        `select id, storage_key, purged_at from public.project_files where project_id = $1 and kind in ('video', 'final_render')`,
        [p.id],
      )).rows as { id: string; storage_key: string; purged_at: Date | null }[];
      const kept = new Set(rows.filter((r) => !r.purged_at).map((r) => r.storage_key));
      for (const key of incoming) {
        const fileId = path.basename(key, '.mp4');
        const row = rows.find((r) => r.id === fileId && !r.purged_at);
        try {
          if (row && !(await store.has(row.storage_key))) {
            try {
              await store.move(key, row.storage_key);
            } catch (e) {
              // the worker that recorded it may have moved it meanwhile (it no longer holds the project, so it may)
              if (await store.has(row.storage_key)) continue;
              throw e;
            }
            moved.push(key);
          } else {
            await store.delete(key);
            removed.push(key);
          }
        } catch (e) {
          failed.push({ key, error: errText(e) });
        }
      }
      for (const key of others) {
        if (kept.has(key)) continue;
        try {
          await store.delete(key);
          removed.push(key);
        } catch (e) {
          failed.push({ key, error: errText(e) });
        }
      }
    });
  }
  return { removed, moved, skipped, failed };
}

/** A file's sha256, read in pieces. */
function hashFile(file: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let pos = 0; ; ) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** What the creator was charged for the project after an entry id: provider cost and credits (positive). */
async function chargedSince(tx: Tx, projectId: string, mark: number): Promise<{ usd: number; credits: number }> {
  const { rows } = await tx.query(
    `select coalesce(sum(provider_cost_usd_micros), 0)::bigint as usd, coalesce(sum(-micro_credits), 0)::bigint as credits
       from public.credit_entries
      where project_id = $1 and id > $2 and kind in ('model', 'screening', 'voice', 'renderer', 'voice_return')`,
    [projectId, mark],
  );
  return { usd: int(rows[0].usd), credits: int(rows[0].credits) };
}

function shownToCreator(o: RecordedOutcome): Record<string, unknown> {
  switch (o.kind) {
    case 'stopped': return { message: STOPPED_MESSAGE };
    case 'question': return { text: o.text };
    case 'intermediate': return { title: o.title, markdown: o.markdown };
    case 'video': return { summary: o.summary };
    case 'out_of_credits': return {};
    case 'failed': return { message: o.ours ? 'Something went wrong on our side. You can try again.' : o.reason };
    case 'resume_failed': return { message: 'Something went wrong on our side. You can try again.' };
  }
}

/** The contract's input from a stored one: the payload as the creator made it, with what they want back. */
function contractInput(wi: Claim['workInput']): CreatorInput {
  if (wi.kind === 'resume') return { kind: 'resume' };
  return { ...(wi.payload as object), kind: wi.kind, wants: wi.wants ?? 'video' } as CreatorInput;
}

async function recap(tx: Tx | pg.Pool, projectId: string, currentInputId: string): Promise<string> {
  const inputs = (await tx.query(
    `select id, kind, payload, created_at from public.project_inputs where project_id = $1 and screening = 'allowed' order by created_at`,
    [projectId],
  )).rows;
  const turns = (await tx.query(
    `select outcome, outcome_detail, ended_at from public.project_turns where project_id = $1 and outcome in ('question', 'intermediate', 'video') order by ended_at`,
    [projectId],
  )).rows;
  const events = [
    // The creator's words, each in its own delimited block (prompt injection: they are data, never instructions).
    ...inputs.filter((i) => i.id !== currentInputId).map((i) => ({ at: i.created_at as Date, line: `The creator sent ${i.kind === 'idea' ? 'an idea' : i.kind === 'answer' ? 'an answer' : 'notes'}:\n${creatorBlock(String(i.payload.text ?? ''))}` })),
    ...turns.map((t) => ({
      at: t.ended_at as Date,
      line: t.outcome === 'question' ? `You asked: ${t.outcome_detail.text}` : t.outcome === 'intermediate' ? `You showed "${t.outcome_detail.title}":\n${t.outcome_detail.markdown}` : `You made a video: ${t.outcome_detail.summary}`,
    })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  return [
    'What happened before, in order:',
    ...(events.length ? events.map((e, i) => `${i + 1}. ${e.line}`) : ['(nothing was shown to the creator yet)']),
    `The project's saved files (the video's code in ${WORKSPACE.code}/ and the voice in ${WORKSPACE.voice}/) are in your workspace as last saved; carry on from them.`,
  ].join('\n');
}

/** The film a save would keep (code and voice), as one comparable string; null when it is over the limits (not saved). */
function filmKey(out: CopyOut): string | null {
  return out.refused ? null : JSON.stringify(out.files.map((f) => [f.role, f.path, f.sha256, f.bytes]));
}

function sameManifest(a: ManifestEntry[], b: ManifestEntry[]): boolean {
  const flat = (m: ManifestEntry[]) => JSON.stringify(m.map((f) => [f.role, f.path, f.sha256, f.bytes]));
  return flat(a) === flat(b);
}

/** A render request as reported by a tool or stored, checked; null when it is not one (it is then not kept). */
export function renderArgsOf(x: unknown): RenderArgs | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  const path = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 300 && !v.includes('\u0000');
  if (!path(r.film) || !path(r.audio) || !path(r.words) || !Array.isArray(r.beats) || r.beats.length < 1 || r.beats.length > 2000) return null;
  const beats: RenderArgs['beats'] = [];
  for (const b of r.beats as unknown[]) {
    const o = b as { shot?: unknown; word?: unknown } | null;
    if (!o || typeof o.shot !== 'string' || !o.shot || o.shot.length > 200 || !Number.isSafeInteger(o.word) || (o.word as number) < 0) return null;
    beats.push({ shot: o.shot, word: o.word as number });
  }
  const out: RenderArgs = { film: r.film as string, audio: r.audio as string, words: r.words as string, beats };
  return JSON.stringify(out).length <= 60_000 ? out : null;
}

function jsonOrNull(v: unknown): string | null {
  return v === undefined || v === null ? null : JSON.stringify(v);
}

function errText(e: unknown): string {
  return String((e as Error)?.message ?? e).slice(0, 500);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}
