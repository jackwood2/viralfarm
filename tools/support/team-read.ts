// REQ-TECH-94: the team's read-only command for debugging a creator's problem, for a person or their coding agent.
// Every subcommand prints JSON on standard output; every read is recorded (who, what, when) by the database.
//
//   node --import tsx tools/support/team-read.ts find <creator id | user id | email>
//   node --import tsx tools/support/team-read.ts alerts  <creator id>
//   node --import tsx tools/support/team-read.ts reports <creator id>          the agent's and the creator's reports
//   node --import tsx tools/support/team-read.ts turns   <creator id> [--project <id>]
//   node --import tsx tools/support/team-read.ts tools   <creator id> [--project <id>]   tools, commands, containers, model calls
//   node --import tsx tools/support/team-read.ts logs    <creator id> [--project <id>]   every log line, no content
//   node --import tsx tools/support/team-read.ts charges <creator id>
//   node --import tsx tools/support/team-read.ts content <creator id> <project id>       ONE project's content (it goes to the model's provider)
//
// Needs VF_TEAM_DB_URL: YOUR OWN connection string, made for you by tools/support/issue-access.ts (keep it in your own
// environment or password manager, never in the repository), and DATABASE_CA_FILE for the remote database
// (docs/setup/database-certificate.md). Nothing else is read. It changes nothing: see reads.ts.
// How to give it to Claude Code: docs/setup/team-agent-access.md.
import { runRead, type Read } from './reads';

const USAGE = `usage: team-read.ts <find|alerts|reports|turns|tools|logs|charges|content> ... (see the top of tools/support/team-read.ts)`;

function parse(argv: string[]): Read {
  const [what, a, b, c] = argv;
  const project = b === '--project' ? c : undefined;
  switch (what) {
    case 'find': return { what, query: argv.slice(1).join(' ') };
    case 'alerts': case 'reports': case 'charges': return { what, creator: a };
    case 'turns': case 'tools': case 'logs': return { what, creator: a, project };
    case 'content': return { what, creator: a, project: b };
    default: throw new Error(USAGE);
  }
}

async function main(): Promise<void> {
  const url = process.env.VF_TEAM_DB_URL?.trim();
  if (!url) throw new Error('VF_TEAM_DB_URL is not set: your own team credential (docs/setup/team-agent-access.md)');
  const read = parse(process.argv.slice(2));
  const rows = await runRead(url, read);
  process.stdout.write(JSON.stringify({ read: read.what, rows }, null, 1) + '\n');
}

main().catch((e) => {
  // The message only: never the connection string.
  process.stderr.write(JSON.stringify({ error: String((e as Error)?.message ?? e).slice(0, 500) }) + '\n');
  process.exit(1);
});
