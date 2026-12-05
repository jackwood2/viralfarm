// REQ-PROD-74: "while the agent works, that it is working and what step it is on (not its private reasoning)".
//
// SHIM: lib/projects has no read for the step a running turn is on. Until it has, the web server reads it here, as the
// service role, from what the back end already records: the open turn of the project (project_turns, ended_at null)
// and the NAME of the last tool the agent called in the conversation's record since that turn began
// (project_session_entries). Only a fixed label chosen from the tool's name leaves this file: never a tool's input, the
// agent's text or its thinking.
import type pg from 'pg';

const LABELS: Record<string, string> = {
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

export const WAITING_TO_START = 'Waiting to start';
export const STARTING = 'Starting';
export const WORKING = 'Working on it';

interface Block { type?: unknown; name?: unknown }

function lastToolName(entry: unknown): string | null {
  const e = entry as { type?: unknown; message?: { content?: unknown } } | null;
  const content = e?.message?.content;
  if (!Array.isArray(content)) return null;
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i] as Block;
    if (b && b.type === 'tool_use' && typeof b.name === 'string') return b.name.replace(/^mcp__[a-z0-9_-]+__/, '');
  }
  return null;
}

/** The step label of a project's running turn, or of a queued project; null when no work is under way. */
export async function currentStep(db: pg.Pool, projectId: string, status: string): Promise<string | null> {
  if (status !== 'queued' && status !== 'running') return null;
  const turn = (await db.query(`select started_at from public.project_turns where project_id = $1 and ended_at is null`, [projectId])).rows[0];
  if (!turn) return status === 'queued' ? WAITING_TO_START : STARTING;
  const { rows } = await db.query(
    `select entry from public.project_session_entries
      where project_id = $1 and created_at >= $2 and entry->>'type' = 'assistant'
      order by seq desc limit 10`,
    [projectId, turn.started_at],
  );
  for (const r of rows) {
    const name = lastToolName(r.entry);
    if (name) return LABELS[name] ?? WORKING;
  }
  return STARTING;
}
