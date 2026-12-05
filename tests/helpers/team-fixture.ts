// A creator's recorded history for the team's reads (REQ-PROD-79's log lines, REQ-TECH-94's door): one project with an
// idea sent, a conversation record holding a tool call and its result (one ok, one an error), a turn that made a video
// and one that failed with the worker's reason, a command, a model call, an alert and a charge. Written straight into
// the tables as the owner with triggers off (session_replication_role = replica), so the rows are exactly these; every
// CHECK still applies. The CONTENT markers (MARK.*) let a test see whether content was returned.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export const MARK = {
  idea: 'SECRET-IDEA-TEXT a film about a cat',
  toolInput: 'SECRET-TOOL-INPUT film/index.html',
  command: 'SECRET-COMMAND ffmpeg -i voice.mp3',
  shown: 'SECRET-SHOWN here is your video',
  reasoning: 'SECRET-REASONING I will draw the cat first',
};

export interface TeamFixture {
  creatorId: string;
  projectId: string;
  turnIds: string[];
  alertId: number;
}

export async function teamFixture(owner: pg.Client, creatorId: string): Promise<TeamFixture> {
  const projectId = randomUUID();
  const inputId = randomUUID();
  const t1 = randomUUID();
  const t2 = randomUUID();
  const session = `sess-${randomUUID()}`;
  const at = (s: number) => new Date(Date.UTC(2027, 0, 10, 12, 0, s));
  await owner.query('begin');
  try {
    await owner.query(`set local session_replication_role = replica`);
    await owner.query(`insert into public.projects (id, creator_id, title, status, session_id, created_at) values ($1, $2, 'Cat film', 'awaiting_input', $3, $4)`, [projectId, creatorId, session, at(0)]);
    await owner.query(
      `insert into public.project_inputs (id, project_id, creator_id, kind, wants, payload, screening, created_at) values ($1, $2, $3, 'idea', 'video', $4, 'allowed', $5)`,
      [inputId, projectId, creatorId, JSON.stringify({ kind: 'idea', text: MARK.idea, wants: 'video' }), at(1)],
    );
    await owner.query(
      `insert into public.project_turns (id, project_id, creator_id, input_id, fence, worker, runner_input_kind, started_at, credit_mark, session_mark,
                                         ended_at, outcome, outcome_detail, ours, cost_usd_micros, micro_credits)
       values ($1, $2, $3, $4, 1, 'worker-a', 'idea', $5, 0, 0, $6, 'video', $7, null, 1500, -3000000)`,
      [t1, projectId, creatorId, inputId, at(2), at(40), JSON.stringify({ text: MARK.shown })],
    );
    await owner.query(
      `insert into public.project_turns (id, project_id, creator_id, input_id, fence, worker, runner_input_kind, started_at, credit_mark, session_mark,
                                         ended_at, outcome, outcome_detail, ours, internal_reason, cost_usd_micros, micro_credits)
       values ($1, $2, $3, $4, 2, 'worker-b', 'resume', $5, 0, 0, $6, 'failed', '{}', true, 'render tool: ffmpeg exited 1', 0, 0)`,
      [t2, projectId, creatorId, inputId, at(50), at(55)],
    );
    await owner.query(`insert into public.project_sessions (project_id, session_id) values ($1, $2)`, [projectId, session]);
    const entry = async (e: unknown, s: number) =>
      owner.query(`insert into public.project_session_entries (project_id, session_id, entry, created_at) values ($1, $2, $3, $4)`, [projectId, session, JSON.stringify(e), at(s)]);
    await entry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: MARK.reasoning }, { type: 'tool_use', id: 'toolu_1', name: 'write_file', input: { path: MARK.toolInput } }] } }, 5);
    await entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } }, 7);
    await entry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'render', input: { draft: true } }] } }, 10);
    await entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'render failed' }] } }, 13);
    await owner.query(
      `insert into public.project_commands (project_id, turn_id, container, seq, command, started_at, duration_ms, ended, exit_code, output_bytes, output_truncated)
       values ($1, $2, 'c1', 1, $3, $4, 1200, 'exit', 0, 42, false)`,
      [projectId, t1, MARK.command, at(20)],
    );
    await owner.query(
      `insert into public.credit_model_calls (call_id, creator_id, project_id, run_id, model, opened_at, outcome, settled_at, cost_usd_micros, usage)
       values ($1, $2, $3, 'run-1', 'claude-test', $4, 'charged', $5, 0, '{"input_tokens": 10}')`,
      [randomUUID(), creatorId, projectId, at(3), at(4)],
    );
    await owner.query(
      `insert into public.credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at)
       values ($1, $2, 'model', -3000000, 1500, 500, 1000, $3, $4)`,
      [creatorId, projectId, `fixture-${randomUUID()}`, at(41)],
    );
    const a = await owner.query(`insert into public.alerts (kind, detail, created_at) values ('project_turn_crashed', $1, $2) returning id`,
      [JSON.stringify({ creatorId, projectId, lostMicroCredits: 1000 }), at(56)]);
    await owner.query('commit');
    return { creatorId, projectId, turnIds: [t1, t2], alertId: Number(a.rows[0].id) };
  } catch (e) {
    await owner.query('rollback').catch(() => {});
    throw e;
  }
}
