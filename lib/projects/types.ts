// lib/projects: the control plane for a video project (REQ-PROD-63 to 69, REQ-TECH-74 to 77).
//
// The first block below is THE CONTRACT WITH THE AGENT RUNNER: the one source of these types. lib/runner imports
// them from here (lib/runner/contract.ts re-exports this file); do not declare them anywhere else.

// ---------------------------------------------------------------------------------------------------
// The contract with the runner
// ---------------------------------------------------------------------------------------------------

/** What the creator wants back from a send (REQ-PROD-66): the full video, or an intermediate result first. */
export type Wants = 'video' | 'intermediate';

/** One mark on a frame of the project's latest video, as the creator made it (REQ-PROD-67). */
export interface FrameMark {
  /** The time in the video, in seconds. */
  seconds: number;
  verdict: 'good' | 'bad';
  note?: string;
  /**
   * A region drawn on the picture, in FRACTIONS of it (0 to 1): x and w across from the left edge, y and h down
   * from the top edge, with x + w <= 1 and y + h <= 1. Never pixels.
   */
  region?: { x: number; y: number; w: number; h: number };
  /** One of the project's reference pictures, given with this mark; it is in RunTurnInput.references. */
  referenceId?: string;
}

/** What the creator sent. Every send but a resume says what is wanted back. */
export type CreatorInput =
  | { kind: 'idea'; text: string; referenceIds?: string[]; wants: Wants }
  | { kind: 'answer'; text: string; wants: Wants }
  | { kind: 'notes'; text: string; frameMarks?: FrameMark[]; referenceIds?: string[]; wants: Wants }
  | { kind: 'resume' }; // credits arrived, or the work was interrupted: carry on where it stopped

/** REQ-PROD-67: the video a notes input's marks were made on, and the frame at each mark. */
export interface MarkedVideo {
  /** The stored video the marks refer to: the project's latest video when the notes were sent. */
  fileId: string;
  /** The code version that video was rendered from, when recorded. */
  codeVersion: number | null;
  /**
   * The picture shown at each mark's time, taken out of that video by the control plane and put in the
   * workspace's `frames/` folder before the turn (`path` is absolute). `markIndex` is the mark's index in
   * `input.frameMarks`.
   */
  frames: { markIndex: number; seconds: number; path: string }[];
}

export type TurnOutcome =
  | { kind: 'question'; text: string }
  | { kind: 'intermediate'; title: string; markdown: string }
  | { kind: 'video'; mp4Path: string; summary: string } // a path inside the turn's workspace (absolute, or relative to it)
  | { kind: 'out_of_credits' } // the gateway or a tool refused for lack of credits
  | { kind: 'failed'; reason: string; ours: boolean } // ours: our fault or the provider's, not the creator's
  /**
   * REQ-TECH-75: the conversation named by `sessionId` could not be resumed (its record could not be loaded). Nothing
   * was done. The control plane starts a new conversation at once, with a recap.
   */
  | { kind: 'resume_failed'; reason: string };

/**
 * A file one of ViralFarm's own tools made during the turn, reported by that tool when it made it (REQ-TECH-74). The
 * control plane keeps a video, and voice audio and timings, only if their bytes hash to one of these (or, for voice,
 * to a file of the version restored before the turn).
 */
export interface ToolOutput {
  kind: 'video' | 'voice_audio' | 'voice_words';
  /** Relative to the workspace, with forward slashes. */
  path: string;
  /** sha256 of the bytes, lower-case hex. */
  sha256: string;
  bytes: number;
  /**
   * REQ-PROD-69 ("an earlier version can be made again from its code, at the price of a render"): for a video, what the
   * render tool was asked to render. Kept (team-only) with the video it made, so its version can be rendered again.
   */
  render?: RenderArgs;
}

/** What the render tool renders, besides the workspace: paths relative to it (the film's entry under film/, the voice's
 * audio and word timings under voice/) and the beats (each shot and the index of its first word). */
export interface RenderArgs {
  film: string;
  audio: string;
  words: string;
  beats: { shot: string; word: number }[];
}

/**
 * REQ-PROD-69: the render tool as the control plane calls it to make an earlier version again (lib/runner's Renderer is
 * one: it charges the creator for the render itself, kind `renderer`, and refuses when the balance does not cover it).
 */
export interface VersionRenderer {
  render(r: RenderArgs & { kind: 'final'; projectId: string; creatorId: string; turnId: string; workspaceDir: string; signal: AbortSignal }): Promise<
    | { ok: true; mp4Path: string; sha256: string; bytes: number }
    | { ok: false; refused: 'technical' | 'credits' | 'error'; message?: string; faults?: { check: string; message: string }[] }
  >;
}

export interface SessionRecordStore { // backs the SDK's SessionStore; lib/projects implements it on Postgres
  append(projectId: string, sessionId: string, entries: unknown[]): Promise<void>;
  load(projectId: string, sessionId: string): Promise<unknown[] | null>;
  /**
   * Optional (chaos finding 2): waits up to `timeoutMs` for every batch of the project still being retried to be
   * written; what is still unwritten then is given up and the record marked incomplete. True: all written.
   */
  flush?(projectId: string, timeoutMs: number): Promise<boolean>;
  /** Optional: gives up the project's unwritten batches WITHOUT marking (the lease was lost: another worker owns the record). */
  drop?(projectId: string, why: string): void;
}

/**
 * REQ-PROD-72 / REQ-TECH-79: how one command the agent ran in the turn's command container ended.
 *   exit     the command ended by itself (exitCode is its own);
 *   timeout  it passed its time limit: every process it started was killed;
 *   credits  the creator's credits did not cover the container's next block: the container was destroyed (or not started);
 *   stopped  the turn ended or was stopped while it ran;
 *   error    ours: the container could not be started, reached or copied from.
 */
export type CommandEnding = 'exit' | 'timeout' | 'credits' | 'stopped' | 'error';

/** What run_command reports back for one command. */
export interface CommandRun {
  ended: CommandEnding;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** stdout or stderr was cut at the output limit. */
  outputTruncated: boolean;
  durationMs: number;
  /**
   * Charged for the container's time since the previous command's reply (the blocks that began meanwhile, the first
   * included when this command started the container), in millionths of a credit.
   */
  costMicroCredits: number;
  /** Files the command made or changed that are now in the project folder (relative paths). */
  broughtBack: string[];
  /** Files it removed that are removed from the project folder too. */
  removed: string[];
  /** Changes it made that are NOT in the project folder (and were undone in the container), and why. */
  notBroughtBack: { path: string; why: string }[];
  /** Why, in words, for `credits`, `stopped` and `error`. */
  message?: string;
}

/** The turn's command container, as the agent's tool uses it. Absent from a turn: the tool is not offered. */
export interface TurnCommands {
  /** The most seconds one command may run (COMMAND_TIMEOUT_SECONDS). */
  readonly maxSeconds: number;
  /** Runs `command` with bash in the project folder (started on first use). Never throws for the command's own failure. */
  run(r: { command: string; timeoutSeconds?: number; signal: AbortSignal }): Promise<CommandRun>;
}

export interface RunTurnInput {
  projectId: string; creatorId: string; turnId: string;
  /** null on the project's first turn, and for a new conversation after one that could not be resumed. */
  sessionId: string | null;
  input: CreatorInput;
  /**
   * REQ-TECH-75: set only when a NEW conversation (sessionId null) replaces one whose record could not be resumed:
   * what happened in the project so far, written by the control plane. Given to the agent before the creator's
   * input, never folded into the creator's text. With a recap, `input` may be `{ kind: 'resume' }`.
   */
  recap: string | null;
  /** REQ-PROD-67: set when `input` is notes with frame marks. */
  marked: MarkedVideo | null;
  /** The project's working files, restored by the control plane before the turn (layout: WORKSPACE below). */
  workspaceDir: string;
  /** The reference pictures the input cites (its own and its marks'), in the workspace's `references/` folder. */
  references: { id: string; path: string }[];
  signal: AbortSignal; // aborted when the worker loses its lease
  /**
   * P1: a final rendered (and paid for) in an earlier turn and not delivered, put back at `renders/final.mp4` by the
   * control plane because the film's code has not changed since it was rendered: the agent may deliver it without
   * rendering again. Relative to the workspace; null or absent when there is none.
   */
  restoredFinal?: string | null;
  /**
   * REQ-PROD-72: the turn's command container (lib/commands), when commands are switched on; the runner then offers
   * run_command. Owned by the control plane, which destroys it when the turn ends in any way.
   */
  commands?: TurnCommands | null;
}

export interface TurnHooks {
  /** A save point: the control plane copies the workspace's code and voice out (REQ-TECH-74, 75). */
  onSavePoint(label: string): Promise<void>;
  /** A tool made a file (REQ-TECH-74). Called as soon as it is made, before the save point that follows it. */
  onToolOutput(output: ToolOutput): Promise<void>;
  /**
   * P2: before write_file writes, why the control plane would NOT keep this film file (the same rule the save's copy-out
   * applies, lib/projects/film-rules.ts, with the project's limits), or null. `path` is relative to the workspace
   * ("film/a.js"), `bytes` the content's length in bytes. The tool refuses the write, telling the agent the rule.
   */
  checkWrite?(path: string, bytes: number): string | null;
}

export interface RunTurnResult { sessionId: string; outcome: TurnOutcome; savePoints: number }
export interface Runner {
  runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult>;
}

/** The workspace's layout, which the runner, its tools and the control plane agree on (README.md). */
export const WORKSPACE = {
  /** The video's code: written by the agent; copied out at every save as a new version (REQ-TECH-74). */
  code: 'film',
  /** Voice audio and its word timings, written only by ViralFarm's voice tool: copied out with the code. */
  voice: 'voice',
  /**
   * Renders, written only by ViralFarm's render tool. The delivered video is taken from here; a final the render tool
   * reported is also kept, undelivered, across a pause or a crash (P1: README.md "An undelivered final"); drafts are not.
   */
  renders: 'renders',
  /** The creator's reference pictures, put here before the turn; never copied out. */
  references: 'references',
  /** The frames at the creator's marks, put here before the turn; never copied out. */
  frames: 'frames',
} as const;

// ---------------------------------------------------------------------------------------------------
// The control plane's own types
// ---------------------------------------------------------------------------------------------------

/** The project's state in the loop. */
export type ProjectStatus =
  | 'awaiting_input' // new, or the agent stopped and showed something: the creator may send
  | 'queued' // a screened input waits for a worker
  | 'running' // a worker holds the project's lease
  | 'paused_no_credits' // REQ-PROD-63: the balance ran out; saved; the creator is asked to add credits
  | 'failed'; // the last turn failed; the creator may try again (resume) or send something new

/** The input a creator sends, as the public API takes it: the contract's input. */
export type SendInput = CreatorInput;

/** REQ-TECH-79: the record of one command (what was run, bounded; how long; how it ended). */
export interface CommandRecord {
  /** The turn's command container this ran in (an id the session made; a new one after an idle stop). */
  container: string;
  /** 1, 2, ... within the turn. */
  seq: number;
  /** What was run, cut to COMMAND_RECORD_MAX_BYTES. */
  command: string;
  startedAt: Date;
  durationMs: number;
  ended: CommandEnding;
  exitCode: number | null;
  /** Bytes of stdout and stderr the agent was given. */
  outputBytes: number;
  outputTruncated: boolean;
}

/** One turn's command session: TurnCommands and the control plane's handle to end it. */
export interface TurnCommandSession extends TurnCommands {
  /** Destroys the container (if any) and stops its block clock. Safe to call more than once; never throws. */
  close(reason: string): Promise<void>;
}

/** What the worker gives a command session for a turn (ProjectWorkerOptions.commands). */
export interface CommandTurn {
  projectId: string;
  creatorId: string;
  turnId: string;
  /** The turn's workspace (absolute). */
  workspaceDir: string;
  /** A folder of the turn's own for copies on their way out (absolute; deleted with the turn). */
  scratchDir: string;
  /** Aborted when the turn is stopped or the worker loses its lease: the container is destroyed at once. */
  signal: AbortSignal;
  /** Records a command (REQ-TECH-79). A failure is logged, never the command's. */
  record(r: CommandRecord): Promise<void>;
  /** The worker's log (container started, blocks, destroyed). */
  log?(entry: Record<string, unknown>): void;
}

export type CommandSessionFactory = (t: CommandTurn) => TurnCommandSession;
