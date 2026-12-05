// REQ-TECH-94: the read-only door for the team's own coding agents, as a library (tools/support/team-read.ts is its
// command line). It connects as the team member's OWN database login (made by tools/support/issue-access.ts), which can
// do one thing: call the functions of schema team_reads (supabase/migrations/20261205130200_team_agent_reads.sql). Each
// of those checks the credential, records the read in team_actions (who, what, when) and returns only what it names.
//
// There is no code path here that changes anything: the only statements sent are the `select * from team_reads.<f>(...)`
// below, each a fixed text with its values as parameters; there is no other query, no transaction of ours, no write. And
// the login could not write even if it tried: it holds no privilege on any table (tests/req-tech-94.spec.ts).
// It holds no provider key and no Supabase key; only the person's own database credential, from the environment.
import pg from 'pg';
import { databaseTls } from '../../lib/db';

export type Read =
  | { what: 'find'; query: string }
  | { what: 'alerts' | 'reports' | 'charges'; creator: string }
  | { what: 'turns' | 'tools' | 'logs'; creator: string; project?: string }
  | { what: 'content'; creator: string; project: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The kinds of log line each subcommand shows (team_logs.log_lines). */
const KINDS: Record<'turns' | 'tools' | 'logs', string[] | null> = {
  turns: ['turn'],
  tools: ['tool', 'command', 'container', 'model_call'],
  logs: null,
};

/** The one statement for a read, and its parameters. Nothing else is ever sent. */
export function statementFor(r: Read): { text: string; values: unknown[] } {
  const id = (v: string | undefined, what: string) => {
    if (typeof v !== 'string' || !UUID.test(v)) throw new Error(`${what} must be a uuid`);
    return v.toLowerCase();
  };
  switch (r.what) {
    case 'find':
      if (typeof r.query !== 'string' || !r.query.trim() || r.query.length > 320) throw new Error('give a creator id, a user id or an email');
      return { text: 'select * from team_reads.find_creator($1)', values: [r.query.trim()] };
    case 'alerts':
      return { text: 'select * from team_reads.alerts($1)', values: [id(r.creator, 'creator')] };
    case 'reports':
      return { text: 'select * from team_reads.reports($1)', values: [id(r.creator, 'creator')] };
    case 'charges':
      return { text: 'select * from team_reads.charges($1)', values: [id(r.creator, 'creator')] };
    case 'turns':
    case 'tools':
    case 'logs':
      return {
        text: 'select * from team_reads.logs($1, $2, $3)',
        values: [id(r.creator, 'creator'), r.project === undefined ? null : id(r.project, 'project'), KINDS[r.what]],
      };
    case 'content':
      return { text: 'select * from team_reads.project_content($1, $2)', values: [id(r.creator, 'creator'), id(r.project, 'project')] };
    default:
      throw new Error('unknown read');
  }
}

/**
 * Runs one read with the person's own credential (`url`: their login's connection string) and returns its rows. TLS to a
 * remote database is checked against DATABASE_CA_FILE (lib/db's rule).
 */
export async function runRead(url: string, r: Read, env: Record<string, string | undefined> = process.env): Promise<Record<string, unknown>[]> {
  const q = statementFor(r);
  const client = new pg.Client({ connectionString: url, ssl: databaseTls(url, env), statement_timeout: 30_000, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return (await client.query(q.text, q.values)).rows;
  } finally {
    await client.end().catch(() => {});
  }
}
