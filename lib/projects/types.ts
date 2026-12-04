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
}

export interface SessionRecordStore { // backs the SDK's SessionStore; lib/projects implements it on Postgres
  append(projectId: string, sessionId: string, entries: unknown[]): Promise<void>;
  load(projectId: string, sessionId: string): Promise<unknown[] | null>;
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
