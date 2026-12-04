// lib/projects: the control plane for a video project (REQ-PROD-63 to 69, REQ-TECH-74 to 77).
//
// The first block below is THE CONTRACT WITH THE AGENT RUNNER, agreed with the Implementer of lib/runner.
// It is copied exactly; do not change it here alone. What the rows need that it cannot carry is in
// `ProposedTurnExtras` further down, passed alongside it (a runner built to the contract alone ignores it),
// and described in README.md ("What the runner contract lacks").

// ---------------------------------------------------------------------------------------------------
// The contract (exact)
// ---------------------------------------------------------------------------------------------------
export type CreatorInput =
  | { kind: 'idea'; text: string; referenceIds?: string[] }
  | { kind: 'answer'; text: string }
  | { kind: 'notes'; text: string; frameMarks?: { seconds: number; verdict: 'good' | 'bad'; note?: string; region?: { x: number; y: number; w: number; h: number } }[]; referenceIds?: string[] }
  | { kind: 'resume' }; // credits arrived; carry on where the work stopped

export type TurnOutcome =
  | { kind: 'question'; text: string }
  | { kind: 'intermediate'; title: string; markdown: string }
  | { kind: 'video'; mp4Path: string; summary: string }   // a path inside the turn's workspace
  | { kind: 'out_of_credits' }                              // the gateway or a tool refused for lack of credits
  | { kind: 'failed'; reason: string; ours: boolean };      // ours: our fault or the provider's, not the creator's

export interface SessionRecordStore {                       // backs the SDK's SessionStore; yours implements it on Postgres
  append(projectId: string, sessionId: string, entries: unknown[]): Promise<void>;
  load(projectId: string, sessionId: string): Promise<unknown[] | null>;
}

export interface RunTurnInput {
  projectId: string; creatorId: string; turnId: string;
  sessionId: string | null;            // null on the project's first turn
  input: CreatorInput;
  workspaceDir: string;                // the project's working files, restored by the control plane before the turn
  references: { id: string; path: string }[];
  signal: AbortSignal;                 // aborted when the worker loses its lease
}
export interface RunTurnResult { sessionId: string; outcome: TurnOutcome; savePoints: number }
export interface Runner {
  runTurn(input: RunTurnInput, hooks: { onSavePoint(label: string): Promise<void> }): Promise<RunTurnResult>;
}

// ---------------------------------------------------------------------------------------------------
// Beyond the contract
// ---------------------------------------------------------------------------------------------------

/** One mark on a frame, as the creator made it (REQ-PROD-67). The contract's mark plus a reference picture. */
export type FrameMark = NonNullable<Extract<CreatorInput, { kind: 'notes' }>['frameMarks']>[number] & { referenceId?: string };

/** What the creator wants back from a send (REQ-PROD-66). */
export type Wants = 'video' | 'intermediate';

/**
 * PROPOSED addition to the contract: what REQ-PROD-66 and 67 need and RunTurnInput cannot carry. The
 * worker passes it to `runTurn` as a second property of the input object (`input.extras`); a runner built
 * to the contract alone ignores it. Until lib/runner reads it, `wants` and the frames reach the agent only
 * as the workspace files described in README.md.
 */
export interface ProposedTurnExtras {
  /** REQ-PROD-66: what the creator asked for with this send; null for a resume of work already under way. */
  wants: Wants | null;
  /** REQ-PROD-67: the frame of the latest video at each marked time, extracted by the control plane. */
  frames: { markIndex: number; seconds: number; path: string }[];
  /** REQ-TECH-75: true when the conversation could not be resumed and a new one is started from the saved files. */
  freshConversationAfterLoss: boolean;
}

export type RunTurnInputWithExtras = RunTurnInput & { extras: ProposedTurnExtras };

/** The project's state in the loop. */
export type ProjectStatus =
  | 'awaiting_input' // new, or the agent stopped and showed something: the creator may send
  | 'queued' // a screened input waits for a worker
  | 'running' // a worker holds the project's lease
  | 'paused_no_credits' // REQ-PROD-63: the balance ran out; saved; the creator is asked to add credits
  | 'failed'; // the last turn failed; the creator may try again (resume) or send something new

/** The input a creator sends, as the public API takes it: the contract's input, the marks with their pictures, and what they want back. */
export type SendInput =
  | { kind: 'idea'; text: string; referenceIds?: string[]; wants: Wants }
  | { kind: 'answer'; text: string; wants: Wants }
  | { kind: 'notes'; text: string; frameMarks?: FrameMark[]; referenceIds?: string[]; wants: Wants }
  | { kind: 'resume' };

/** The workspace's layout, which the runner and its tools must agree with (README.md). */
export const WORKSPACE = {
  /** The video's code: copied out at every save as a new version (REQ-TECH-74). */
  code: 'film',
  /** Voice audio, written by ViralFarm's voice tool: copied out with the code. */
  voice: 'voice',
  /** The creator's reference pictures, put here before the turn; never copied out. */
  references: 'references',
  /** The frames at the creator's marks, put here before the turn; never copied out. */
  frames: 'frames',
} as const;
