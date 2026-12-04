// The project-turn contract between the host (lib/projects) and the agent's runner. Its one source is
// lib/projects/types.ts; this file only re-exports it, so the two sides cannot drift.
export type {
  Wants, FrameMark, CreatorInput, MarkedVideo, TurnOutcome, ToolOutput, SessionRecordStore,
  RunTurnInput, TurnHooks, RunTurnResult, Runner,
} from '../projects/types';
export { WORKSPACE } from '../projects/types';
