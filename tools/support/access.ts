// REQ-TECH-94: how a team member gets, and loses, the credential their coding agent reads with. Run by the database's
// OWNER only (the migrations' role: on Supabase `postgres`), never by the web app or the agent.
//
//   issue    a LOGIN role of its own for the person (vf_agent_<name>), with a password made here from 32 random bytes
//            and shown ONCE to whoever runs it (nothing is written to a file), a member of viralfarm_team_reader (its
//            only privilege: the read functions of schema team_reads), at most 2 connections, 30 s per statement; and a
//            row in team_private.agent_credentials naming the team member it is for (their Supabase user id and email:
//            what team_actions records as "who"). There is no shared password: each person has their own, and the
//            database knows only its hash.
//   revoke   the credential row marked revoked (every read function refuses it from then on, even in a session already
//            open), the person's sessions ended where the owner may, and the role dropped (it can no longer sign in).
import { randomBytes } from 'node:crypto';
import type pg from 'pg';

type Q = Pick<pg.Client, 'query'>;

export const ROLE_PREFIX = 'vf_agent_';
const NAME = /^[a-z0-9_]{1,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function roleNameFor(name: string): string {
  if (!NAME.test(name)) throw new Error('the name must be 1 to 40 of a-z, 0-9 and _ (it becomes vf_agent_<name>)');
  return `${ROLE_PREFIX}${name}`;
}

export interface Issued {
  roleName: string;
  /** Shown once to whoever issues it; give it to the person by a private channel. */
  password: string;
}

export async function issueAccess(owner: Q, input: { name: string; memberUserId: string; memberEmail: string | null; issuedBy: string }): Promise<Issued> {
  const roleName = roleNameFor(input.name);
  if (!UUID.test(input.memberUserId)) throw new Error('the team member\'s Supabase user id must be a uuid');
  const issuedBy = input.issuedBy.trim();
  if (!issuedBy || issuedBy.length > 200) throw new Error('say who is issuing it (1 to 200 characters)');
  const password = randomBytes(32).toString('base64url');
  await owner.query('begin');
  try {
    const exists = await owner.query(`select 1 from pg_roles where rolname = $1`, [roleName]);
    if (exists.rows.length) throw new Error(`${roleName} exists already: revoke it first, or choose another name`);
    // A role name and a password cannot be parameters in CREATE ROLE: both are checked above (name) or made here
    // (password: base64url, no quote can occur in it).
    await owner.query(`create role ${roleName} login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2 password '${password}'`);
    await owner.query(`grant viralfarm_team_reader to ${roleName}`);
    await owner.query(`alter role ${roleName} set statement_timeout = '30s'`);
    await owner.query(`alter role ${roleName} set idle_in_transaction_session_timeout = '60s'`);
    await owner.query(
      `insert into team_private.agent_credentials (role_name, member_user_id, member_email, issued_by) values ($1, $2, $3, $4)`,
      [roleName, input.memberUserId.toLowerCase(), input.memberEmail, issuedBy],
    );
    await owner.query('commit');
  } catch (e) {
    await owner.query('rollback').catch(() => {});
    throw e;
  }
  return { roleName, password };
}

export async function revokeAccess(owner: Q, input: { name: string }): Promise<{ revoked: boolean; dropped: boolean; sessionsEnded: number }> {
  const roleName = roleNameFor(input.name);
  const r = await owner.query(`update team_private.agent_credentials set revoked_at = now() where role_name = $1 and revoked_at is null returning 1`, [roleName]);
  let sessionsEnded = 0;
  try {
    const s = await owner.query(`select count(*) filter (where pg_terminate_backend(pid))::int as n from pg_stat_activity where usename = $1`, [roleName]);
    sessionsEnded = s.rows[0]?.n ?? 0;
  } catch {
    // The owner may not end another role's sessions on every host: the credential row is revoked anyway, so every read
    // in such a session is refused from now on.
  }
  const exists = await owner.query(`select 1 from pg_roles where rolname = $1`, [roleName]);
  if (exists.rows.length) await owner.query(`drop role ${roleName}`);
  return { revoked: r.rows.length > 0, dropped: exists.rows.length > 0, sessionsEnded };
}
