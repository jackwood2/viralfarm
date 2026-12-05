// REQ-TECH-94: takes a team member's read credential away (access.ts says what it does). Run by the owner, as
// issue-access.ts:
//
//   node --import tsx tools/support/revoke-access.ts --name alice
import pg from 'pg';
import { databaseTls } from '../../lib/db';
import { revokeAccess } from './access';

async function main(): Promise<void> {
  const ownerUrl = process.env.SUPABASE_DB_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!ownerUrl) throw new Error('set SUPABASE_DB_URL (the database owner\'s connection) in this process only');
  const i = process.argv.indexOf('--name');
  const name = i > 0 ? process.argv[i + 1] : undefined;
  if (!name) throw new Error('usage: revoke-access.ts --name <name>');
  const owner = new pg.Client({ connectionString: ownerUrl, ssl: databaseTls(ownerUrl) });
  await owner.connect();
  try {
    process.stdout.write(JSON.stringify(await revokeAccess(owner, { name })) + '\n');
  } finally {
    await owner.end();
  }
}

main().catch((e) => { process.stderr.write(`revoke-access: ${String((e as Error)?.message ?? e).slice(0, 300)}\n`); process.exit(1); });
