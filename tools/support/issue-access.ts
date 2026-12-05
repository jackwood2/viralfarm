// REQ-TECH-94: issues a team member's own read credential for their coding agent (access.ts says what it makes).
// Run by the owner, with the database owner's connection (SUPABASE_DB_URL, the migrations' login) and DATABASE_CA_FILE:
//
//   node --import tsx tools/support/issue-access.ts --name alice --member <supabase user id> --email alice@... --by "<who issues>"
//
// Prints the role, its password ONCE, and the person's connection string (VF_TEAM_DB_URL): give them to the person by a
// private channel. Nothing is written to a file.
import pg from 'pg';
import { databaseTls } from '../../lib/db';
import { issueAccess } from './access';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const ownerUrl = process.env.SUPABASE_DB_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!ownerUrl) throw new Error('set SUPABASE_DB_URL (the database owner\'s connection) in this process only');
  const name = arg('name'); const member = arg('member'); const by = arg('by');
  if (!name || !member || !by) throw new Error('usage: issue-access.ts --name <a-z0-9_> --member <supabase user id> [--email <email>] --by <who issues>');
  const owner = new pg.Client({ connectionString: ownerUrl, ssl: databaseTls(ownerUrl) });
  await owner.connect();
  try {
    const issued = await issueAccess(owner, { name, memberUserId: member, memberEmail: arg('email') ?? null, issuedBy: by });
    const u = new URL(ownerUrl);
    // Supabase's pooler names a login `<role>.<project ref>`: the same suffix as the owner's login, if it has one.
    const suffix = decodeURIComponent(u.username).includes('.') ? decodeURIComponent(u.username).slice(decodeURIComponent(u.username).indexOf('.')) : '';
    u.username = encodeURIComponent(`${issued.roleName}${suffix}`);
    u.password = encodeURIComponent(issued.password);
    process.stdout.write(`role: ${issued.roleName}\nVF_TEAM_DB_URL=${u.toString()}\n# Shown once. Give it to the person privately; it is theirs alone. Revoke with tools/support/revoke-access.ts --name ${name}\n`);
  } finally {
    await owner.end();
  }
}

main().catch((e) => { process.stderr.write(`issue-access: ${String((e as Error)?.message ?? e).slice(0, 300)}\n`); process.exit(1); });
