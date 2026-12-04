// The project-turn contract between the host (lib/projects) and the agent's runner (REQ-PROD-65, 66, 67, 70; REQ-TECH-75,
// 76). Another Implementer is writing these same types into lib/projects/types.ts at the same time; until that file
// exists they are declared here, IDENTICALLY, and the Orchestrator merges them (this file then re-exports from there).

export type CreatorInput =
  | { kind: 'idea'; text: string; referenceIds?: string[] }
  | { kind: 'answer'; text: string }
  | { kind: 'notes'; text: string; frameMarks?: { seconds: number; verdict: 'good' | 'bad'; note?: string; region?: { x: number; y: number; w: number; h: number } }[]; referenceIds?: string[] }
  | { kind: 'resume' };
export type TurnOutcome =
  | { kind: 'question'; text: string }
  | { kind: 'intermediate'; title: string; markdown: string }
  | { kind: 'video'; mp4Path: string; summary: string }
  | { kind: 'out_of_credits' }
  | { kind: 'failed'; reason: string; ours: boolean };
export interface SessionRecordStore {
  append(projectId: string, sessionId: string, entries: unknown[]): Promise<void>;
  load(projectId: string, sessionId: string): Promise<unknown[] | null>;
}
export interface RunTurnInput {
  projectId: string; creatorId: string; turnId: string;
  sessionId: string | null; input: CreatorInput; workspaceDir: string;
  references: { id: string; path: string }[]; signal: AbortSignal;
}
export interface RunTurnResult { sessionId: string; outcome: TurnOutcome; savePoints: number }
export interface Runner {
  runTurn(input: RunTurnInput, hooks: { onSavePoint(label: string): Promise<void> }): Promise<RunTurnResult>;
}
