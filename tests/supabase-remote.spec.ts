// The database scripts on the REAL Supabase project, as its real roles and through its real Data API
// (docs/research/supabase-first-apply-2026-12-05.md). SKIPPED unless SUPABASE_REMOTE_TESTS=1, so the ordinary
// suite never touches the remote project.
//
// Needs SUPABASE_URL, SUPABASE_ANON_KEY (the publishable key), SUPABASE_SERVICE_ROLE_KEY (the secret key) and
// SUPABASE_DB_URL (the session pooler, TLS) in the environment. Load only those, e.g.
//   set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/supabase-remote.spec.ts
// The scripts must already be applied to the project. Nothing secret is printed: every error that leaves this file
// has the project's host, reference and keys replaced by <project>.
//
// What it does: makes two throwaway Auth users (vf-remote-test-<random>-a/b@example.com) with the admin API, signs each
// in, gives each a creator, a channel, a plan grant, a charge, a project and a job through lib/credits, lib/projects
// and lib/jobs working as service_role (A's project is worked through one turn with a video, as
// tests/projects-db.spec.ts does locally), then checks, through the Data API and through SQL with the real roles:
// each creator reads exactly their own rows of every table a creator may read; never another's; never a money table,
// a cost or rate column, a private schema or a service-only function; nothing is written; anon reads nothing; the
// secret key reads what the back end needs and still cannot delete. Afterwards it removes every row it made and the
// two users, and checks that nothing is left. A run that dies leaves users named vf-remote-test-*: the next run
// removes them and their rows first.
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance, charge, grantPlanCredits } from '../lib/credits';
import { createJob } from '../lib/jobs';
import {
  createProject, deleteProject, listProjects, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, removeProjectContent, sendInput,
} from '../lib/projects';
import { expectedMicroCredits } from './helpers/credits-db';
import { fakeMp4, PROJECT_ENV, ScriptedRunner, StandInScreener, standInFrames, tempDir } from './helpers/projects-fakes';
import { remoteSsl } from './helpers/remote-db';
import { issueAccess, revokeAccess } from '../tools/support/access';
import { runRead } from '../tools/support/reads';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const EMAIL_PREFIX = 'vf-remote-test-';

// ---------------------------------------------------------------------------------------------------------------
// Settings, and keeping them out of every message
// ---------------------------------------------------------------------------------------------------------------
const NEEDED = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL'] as const;
const cfg = () => {
  const missing = NEEDED.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`SUPABASE_REMOTE_TESTS=1 needs ${missing.join(', ')} in the environment`);
  return {
    url: (process.env.SUPABASE_URL as string).replace(/\/+$/, ''),
    publishable: process.env.SUPABASE_ANON_KEY as string,
    secret: process.env.SUPABASE_SERVICE_ROLE_KEY as string,
    db: process.env.SUPABASE_DB_URL as string,
  };
};

/** Replaces anything that names the project or is a key with <project>. */
function scrub(s: string): string {
  if (!ON) return s;
  const c = cfg();
  const words = new Set<string>([c.publishable, c.secret]);
  for (const u of [c.url, c.db]) {
    try {
      const p = new URL(u);
      words.add(p.hostname);
      if (p.password) words.add(decodeURIComponent(p.password));
      if (p.password) words.add(p.password);
      if (p.username) words.add(p.username);
      for (const part of [...p.hostname.split('.'), ...p.username.split('.')]) if (/^[a-z0-9]{16,}$/.test(part)) words.add(part);
    } catch {
      /* not a URL */
    }
  }
  let out = s;
  for (const w of [...words].filter((w) => w.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(w).join('<project>');
  return out;
}

async function scrubbed<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const err = e as Error & { code?: string };
    const clean = new Error(scrub(err?.message ?? String(e))) as Error & { code?: string };
    clean.code = err?.code;
    clean.stack = scrub(err?.stack ?? '');
    throw clean;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The Data API and Auth over HTTPS
// ---------------------------------------------------------------------------------------------------------------
interface ApiReply {
  status: number;
  body: any;
  code?: string;
}

/** A Data API or Auth call. `who`: 'anon' (publishable key alone), 'service' (secret key) or a user's access token. */
async function api(
  path: string,
  who: 'anon' | 'service' | { token: string },
  init: { method?: string; body?: unknown; profile?: string; prefer?: string } = {},
): Promise<ApiReply> {
  return scrubbed(async () => {
    const c = cfg();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (who === 'anon') headers.apikey = c.publishable;
    else if (who === 'service') {
      headers.apikey = c.secret;
      headers.authorization = `Bearer ${c.secret}`;
    } else {
      headers.apikey = c.publishable;
      headers.authorization = `Bearer ${who.token}`;
    }
    if (init.profile) {
      headers['accept-profile'] = init.profile;
      headers['content-profile'] = init.profile;
    }
    if (init.prefer) headers.prefer = init.prefer;
    const r = await fetch(c.url + path, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    const text = await r.text();
    let body: any = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: r.status, body, code: body && typeof body === 'object' && !Array.isArray(body) ? body.code : undefined };
  });
}

/** What a refusal for lack of privilege looks like through the Data API: Postgres's 42501, 401 for anon, 403 for a user. */
function expectDenied(r: ApiReply, what: string) {
  expect({ what, code: r.code, deniedStatus: r.status === 401 || r.status === 403 }).toEqual({ what, code: '42501', deniedStatus: true });
}

interface TestUser {
  authId: string;
  email: string;
  token: string;
  creatorId: string;
  channelId: string;
  projectIds: string[];
}

async function createAuthUser(tag: string): Promise<{ authId: string; email: string; token: string }> {
  const email = `${EMAIL_PREFIX}${randomUUID().slice(0, 8)}-${tag}@example.com`;
  const password = randomBytes(24).toString('base64url');
  const made = await api('/auth/v1/admin/users', 'service', { method: 'POST', body: { email, password, email_confirm: true } });
  if (made.status !== 200 || !made.body?.id) throw new Error(`creating a test user failed: HTTP ${made.status} ${made.code ?? ''}`);
  const signed = await api('/auth/v1/token?grant_type=password', 'anon', { method: 'POST', body: { email, password } });
  if (signed.status !== 200 || !signed.body?.access_token) {
    await api(`/auth/v1/admin/users/${made.body.id}`, 'service', { method: 'DELETE' });
    throw new Error(`signing in a test user failed: HTTP ${signed.status} ${signed.body?.error_code ?? ''}`);
  }
  return { authId: made.body.id, email, token: signed.body.access_token };
}

async function testAuthUsers(): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = [];
  for (let page = 1; page < 50; page++) {
    const r = await api(`/auth/v1/admin/users?page=${page}&per_page=200`, 'service');
    if (r.status !== 200) throw new Error(`listing users failed: HTTP ${r.status}`);
    const users: { id: string; email?: string }[] = r.body?.users ?? [];
    for (const u of users) if (u.email?.startsWith(EMAIL_PREFIX) && u.email.endsWith('@example.com')) out.push({ id: u.id, email: u.email });
    if (users.length < 200) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// SQL: the owner's connection (postgres), service_role, and a role played as on the Data API
// ---------------------------------------------------------------------------------------------------------------
let admin: pg.Pool;
let service: pg.Pool;

function pool(role: 'postgres' | 'service_role', max: number): pg.Pool {
  const p = new pg.Pool({ connectionString: cfg().db, ssl: remoteSsl(cfg().db), max });
  p.on('error', () => {});
  // The session pooler ignores a startup option such as `-c role=service_role` (the connection stays postgres), so
  // the role is set on each new connection; pg runs it before any query the pool hands that connection to.
  if (role === 'service_role') p.on('connect', (c) => void c.query('set role service_role').catch(() => {}));
  return p;
}

/** Runs fn as `role` (with `userId` as the token's subject, as the Data API sets it), in a transaction rolled back. */
async function as<T>(role: 'anon' | 'authenticated' | 'service_role', userId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return scrubbed(async () => {
    const c = await admin.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(userId ? { sub: userId, role } : { role })]);
      await c.query(`set local role ${role}`);
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => {});
      c.release();
    }
  });
}

async function sqlDenied(role: 'anon' | 'authenticated' | 'service_role', userId: string | null, sql: string): Promise<string | undefined> {
  try {
    await as(role, userId, (c) => c.query(sql));
    return 'allowed';
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a creator may read, and how to tell whose a row is
// ---------------------------------------------------------------------------------------------------------------
/** Every relation a creator may read: the columns asked for, the key compared, and (for $1 = a creator) their rows. */
const READABLE: Record<string, { cols: string; key: string; own: string }> = {
  creators: { cols: 'id,user_id', key: 'id', own: `id = $1` },
  channels: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  budget_caps: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  cap_periods: { cols: 'cap_id,period_start', key: 'cap_id', own: `cap_id in (select id from public.budget_caps where creator_id = $1)` },
  reservations: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  ledger_entries: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  jobs: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  job_stages: { cols: 'job_id,stage', key: 'job_id', own: `job_id in (select id from public.jobs where creator_id = $1)` },
  credit_entries: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  credit_balances: { cols: 'creator_id,micro_credits', key: 'creator_id', own: `creator_id = $1` },
  projects: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  project_inputs: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  project_turns: { cols: 'id,creator_id', key: 'id', own: `creator_id = $1` },
  project_code_versions: { cols: 'project_id,version', key: 'project_id', own: `project_id in (select id from public.projects where creator_id = $1)` },
  project_files: { cols: 'id,project_id', key: 'id', own: `project_id in (select id from public.projects where creator_id = $1)` },
  // supabase/migrations/20261205020000_payments.sql (applied remotely 2026-12-05, docs/handover/web-app.md)
  payments_subscriptions: { cols: 'creator_id,status', key: 'creator_id', own: `creator_id = $1` },
  creator_plans: { cols: 'creator_id,status', key: 'creator_id', own: `creator_id = $1` },
};
/**
 * Relations this test fills for both users (A also has a turn, a code version and files). The rest may be empty here:
 * job_stages (a stage row appears when a worker claims it), cap_periods, reservations and ledger_entries (the old
 * budget ledger's, not driven here); for those the check proves only that nothing else is visible.
 */
const FILLED_FOR_BOTH = ['creators', 'channels', 'budget_caps', 'jobs', 'credit_entries', 'credit_balances', 'projects', 'project_inputs'];
const FILLED_FOR_A = [...FILLED_FOR_BOTH, 'project_turns', 'project_code_versions', 'project_files'];
/** Must never be readable by a creator: money, costs, provider calls, alerts, the agent's record and commands. */
const NEVER_READABLE = [
  'credit_accounts', 'credit_model_calls', 'cost_log', 'cost_log_calls', 'provider_calls', 'provider_call_closes', 'alerts',
  'alert_delivery_attempts', 'ops_task_runs', 'job_attempts', 'job_events', 'job_budget_refusals', 'project_sessions',
  'project_session_entries', 'project_commands', 'cap_period_total_mismatches',
  'payments_customers', 'payments_checkouts', 'payments_events', 'payments_grants',
  // supabase/migrations/20261205060000_project_stops_and_remakes.sql and 20261205060100_project_media_links.sql
  // (docs/handover/projects-web-wiring.md): the creators' stop requests and the links counted per creator, team-only
  'project_stop_requests', 'project_media_links',
  // 20261205070000_payments_creator_claims.sql, 20261205080000_render_slots.sql, 20261205080100_container_runs.sql
  // (docs/handover/migrations-and-projects-fixes.md): who may talk to Stripe for a creator, the shared count of render
  // containers, and each job container's record with its provider price: team-only
  ...['payments_creator_claims', 'render_slot_claims', 'container_runs'],
  // 20261205110300_team_actions.sql (docs/handover/delete-and-team-page.md): what the team did, and alerts dealt with
  ...['team_actions', 'alert_resolutions'],
  // 20261205130000_free_allowance_and_plan_change.sql, 20261205130100_creator_blocks.sql
  // (docs/handover/accounts-plans-team.md): who received the free allowance, and every block and unblock
  ...['free_allowance_grants', 'creator_blocks'],
  // 20261205140000_voice_attempts.sql (REQ-PROD-80) and 20261205150500_program_heartbeats.sql (REQ-TECH-93): each voice
  // attempt with its provider price, and each program's heartbeat: team-only
  ...['voice_attempts', 'program_heartbeats'],
];
/** Added by the scripts above: no privilege of any kind for anon or authenticated; what service_role holds. */
const TEAM_ONLY_SINCE_DAY_2: Record<string, string[]> = {
  payments_creator_claims: ['INSERT', 'SELECT', 'UPDATE'],
  render_slot_claims: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  container_runs: ['INSERT', 'SELECT', 'UPDATE'],
  team_actions: ['INSERT', 'SELECT'],
  alert_resolutions: ['INSERT', 'SELECT'],
  free_allowance_grants: ['INSERT', 'SELECT'],
  creator_blocks: ['INSERT', 'SELECT'],
  voice_attempts: ['INSERT', 'SELECT', 'UPDATE'],
  program_heartbeats: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
};
/** Columns that hold a cost, a rate, a lease or internal detail: never readable by a creator. */
const SECRET_COLUMNS: Record<string, string[]> = {
  credit_entries: ['provider_cost_usd_micros', 'credit_covers_usd_micros', 'credits_per_usd', 'rollover_cap_micro_credits', 'refund_by', 'idempotency_key'],
  project_turns: ['cost_usd_micros', 'micro_credits', 'lost_cost_usd_micros', 'lost_micro_credits', 'internal_reason', 'credit_mark', 'worker'],
  projects: ['lease_token', 'lease_holder', 'fence', 'session_id', 'deleted_by', 'content_removed_at', 'sending_input_id', 'sending_until'],
  project_inputs: ['delivered'],
  project_files: ['sha256', 'turn_id', 'purged_at', 'render_request'],
  project_code_versions: ['turn_id'],
  payments_subscriptions: ['stripe_subscription_id', 'stripe_customer_id', 'price_id', 'fetched_at', 'canceled_at'],
};
const PRIVATE_SCHEMAS = ['ledger_private', 'jobs_private', 'ops_private', 'credits_private', 'credits_read', 'projects_private', 'payments_private', 'render_slots_private', 'container_runs_private', 'team_private', 'supabase_migrations',
  // 20261205130000 to 130200 (docs/handover/accounts-plans-team.md); team_reads, the agents' SECURITY DEFINER door, is
  // checked apart (its own test below), so the rule "no SECURITY DEFINER" still holds for every other private schema.
  'accounts_private', 'team_logs', 'team_reads',
  // 20261205140000_voice_attempts.sql
  'voice_attempts_private'];
/** The private schemas whose functions must all be SECURITY INVOKER (every one but the agents' door). */
const INVOKER_SCHEMAS = PRIVATE_SCHEMAS.filter((x) => x !== 'team_reads');

async function ownKeys(table: string, creatorId: string): Promise<string[]> {
  const t = READABLE[table];
  const { rows } = await admin.query(`select ${t.key}::text as k from public.${table} where ${t.own}`, [creatorId]);
  return rows.map((r) => r.k as string).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Making the rows, and removing them
// ---------------------------------------------------------------------------------------------------------------
const billingMonth = () => new Date().toISOString().slice(0, 7);
const GRANT_MICRO = Number(PROJECT_ENV.PLAN_MONTHLY_CREDITS) * 1_000_000;
const CHARGE_USD_MICROS = 1_234;

async function makeCreatorFor(authId: string): Promise<{ creatorId: string; channelId: string }> {
  const c = await admin.query(`insert into public.creators (user_id, has_active_plan) values ($1, true) returning id`, [authId]);
  const ch = await admin.query(`insert into public.channels (creator_id) values ($1) returning id`, [c.rows[0].id]);
  return { creatorId: c.rows[0].id, channelId: ch.rows[0].id };
}

/** A project worked through one turn with a video, as service_role (tests/projects-db.spec.ts's workedProject). */
async function workedProject(creatorId: string): Promise<string> {
  const root = tempDir('remote');
  const store = new LocalDirProjectStore(`${root}/store`);
  const sessions = new PostgresSessionRecordStore(service);
  const runner = new ScriptedRunner(service, sessions).then(async (c) => {
    c.write('film/film.js', 'f');
    await c.modelCall(4_000);
    await c.save('s');
    await c.render('o.mp4', fakeMp4('v'));
    return { kind: 'video', mp4Path: 'o.mp4', summary: 's' };
  });
  const { projectId } = await createProject(service, { creatorId, title: 'remote test' });
  await sendInput({ db: service, store, screener: new StandInScreener(service), env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
  const worker = new ProjectWorker({ pool: service, store, runner, sessions, workRoot: `${root}/work`, workerId: 'remote-test', frames: standInFrames, env: PROJECT_ENV });
  const ran = await worker.runOnce();
  if ((ran as { outcome?: string }).outcome !== 'video') throw new Error(`the worked project ended ${JSON.stringify(ran)}`);
  return projectId;
}

/**
 * Removes every row belonging to these creators. Most tables refuse DELETE to every role, the owner included, by
 * trigger; so, in ONE transaction as the owner: user triggers off on the tables touched, the rows deleted children
 * first, the triggers back on, a check that no user trigger in public is left disabled, then commit. Any failure rolls
 * the whole thing back, so the guards are never off outside this transaction.
 */
async function removeRows(creatorIds: string[]): Promise<void> {
  if (!creatorIds.length) return;
  const c = await admin.connect();
  try {
    await c.query('begin');
    await c.query(`set local lock_timeout = '20s'`);
    const { rows: tables } = await c.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1`,
    );
    for (const t of tables) await c.query(`alter table public.${pg.escapeIdentifier(t.relname)} disable trigger user`);
    const C = creatorIds;
    const P = `(select id from public.projects where creator_id = any($1))`;
    const J = `(select id from public.jobs where creator_id = any($1))`;
    for (const sql of [
      `delete from public.project_session_entries where project_id in ${P}`,
      `delete from public.project_sessions where project_id in ${P}`,
      `delete from public.project_commands where project_id in ${P}`,
      `delete from public.project_media_links where project_id in ${P} or creator_id = any($1)`,
      `delete from public.project_stop_requests where project_id in ${P} or creator_id = any($1)`,
      `delete from public.project_files where project_id in ${P}`,
      `delete from public.project_code_versions where project_id in ${P}`,
      `delete from public.project_turns where project_id in ${P} or creator_id = any($1)`,
      // projects.work_input_id and project_inputs.project_id refer to each other (and a check forbids clearing the
      // first while it is in use), so both go in one statement: the foreign keys are checked at its end.
      `with i as (delete from public.project_inputs where project_id in ${P} or creator_id = any($1) returning 1)
       delete from public.projects where creator_id = any($1)`,
      `delete from public.team_actions where creator_id = any($1)`,
      `delete from public.free_allowance_grants where creator_id = any($1)`,
      `delete from public.creator_blocks where creator_id = any($1)`,
      `delete from public.alert_resolutions where refund_entry_id in (select id from public.credit_entries where creator_id = any($1))`,
      `delete from public.credit_model_calls where creator_id = any($1)`,
      `delete from public.container_runs where creator_id = any($1)`,
      `delete from public.render_slot_claims where creator_id = any($1)`,
      `delete from public.payments_creator_claims where creator_id = any($1)`,
      `delete from public.credit_entries where creator_id = any($1)`,
      `delete from public.credit_accounts where creator_id = any($1)`,
      `delete from public.alerts where job_id in ${J}`,
      `delete from public.provider_call_closes where call_id in (select call_id from public.provider_calls where job_id in ${J})`,
      `delete from public.cost_log_calls where call_id in (select call_id from public.provider_calls where job_id in ${J})`,
      `delete from public.cost_log where job_id in ${J}`,
      `delete from public.provider_calls where job_id in ${J}`,
      `delete from public.job_attempts where job_id in ${J}`,
      `delete from public.job_events where job_id in ${J}`,
      `delete from public.job_budget_refusals where job_id in ${J}`,
      `delete from public.job_stages where job_id in ${J}`,
      `delete from public.ledger_entries where creator_id = any($1)`,
      `delete from public.reservations where creator_id = any($1)`,
      `delete from public.jobs where creator_id = any($1)`,
      `delete from public.creators where id = any($1)`, // channels, budget_caps, cap_periods follow by cascade
    ]) {
      await c.query(sql, sql.includes('$1') ? [C] : []);
    }
    for (const t of tables) await c.query(`alter table public.${pg.escapeIdentifier(t.relname)} enable trigger user`);
    const off = await c.query(
      `select count(*)::int as n from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and not t.tgisinternal and t.tgenabled = 'D'`,
    );
    if (off.rows[0].n !== 0) throw new Error(`${off.rows[0].n} triggers would be left disabled; rolled back`);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Removes the rows and the Auth users of every earlier or current test user (vf-remote-test-*@example.com). */
async function removeTestUsers(): Promise<{ users: number }> {
  return scrubbed(async () => {
    const users = await testAuthUsers();
    const ids = users.map((u) => u.id);
    if (ids.length) {
      const { rows } = await admin.query(`select id from public.creators where user_id = any($1::uuid[])`, [ids]);
      await removeRows(rows.map((r) => r.id as string));
    }
    for (const u of users) {
      const r = await api(`/auth/v1/admin/users/${u.id}`, 'service', { method: 'DELETE' });
      if (r.status !== 200) throw new Error(`deleting a test user failed: HTTP ${r.status}`);
    }
    return { users: users.length };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------
let A: TestUser;
let B: TestUser;
const made: { balanceA?: number; grantA?: number; chargeA?: number; listedA?: string[]; jobs: string[] } = { jobs: [] };

describe.skipIf(!ON)('the real Supabase project: roles, row-level security and the Data API', () => {
  beforeAll(async () => {
    await scrubbed(async () => {
      admin = pool('postgres', 3);
      service = pool('service_role', 4);
      const who = await service.query('select current_user as u');
      expect(who.rows[0].u).toBe('service_role');
      await removeTestUsers(); // leftovers of a run that died
      const users: TestUser[] = [];
      for (const tag of ['a', 'b']) {
        const u = await createAuthUser(tag);
        const { creatorId, channelId } = await makeCreatorFor(u.authId);
        users.push({ ...u, creatorId, channelId, projectIds: [] });
      }
      [A, B] = users;

      // The back end's work, through the libraries, as service_role.
      for (const u of users) {
        const g = await grantPlanCredits(service, { creatorId: u.creatorId, billingMonth: billingMonth(), hasPaidPlan: true }, { env: PROJECT_ENV });
        const { projectId } = await createProject(service, { creatorId: u.creatorId, title: 'remote test' });
        u.projectIds.push(projectId);
        const ch = await charge(
          service,
          { creatorId: u.creatorId, projectId, kind: 'model', providerCostUsdMicros: CHARGE_USD_MICROS, idempotencyKey: `remote-test:${randomUUID()}` },
          { env: PROJECT_ENV },
        );
        if (u === A) {
          made.grantA = Number(g.entry.microCredits);
          made.chargeA = Number(ch.entry.microCredits);
        }
        await sendInput(
          { db: service, store: new LocalDirProjectStore(`${tempDir('remote-send')}/store`), screener: new StandInScreener(service), env: PROJECT_ENV },
          { projectId, creatorId: u.creatorId, input: { kind: 'idea', text: 'y', wants: 'intermediate' } },
        );
        const job = await createJob(service, { channelId: u.channelId, projectId, flow: 'manual', kind: 'first', creatorId: u.creatorId });
        made.jobs.push(job.id);
      }
      made.balanceA = await balance(service, A.creatorId, { env: PROJECT_ENV });
      made.listedA = (await listProjects(service, { creatorId: A.creatorId })).map((p) => p.id);
      A.projectIds.push(await workedProject(A.creatorId));
    });
  });

  afterAll(async () => {
    if (!admin) return;
    try {
      const removed = await removeTestUsers();
      expect(removed.users).toBeGreaterThanOrEqual(0);
      // Nothing of theirs is left.
      const ids = [A?.creatorId, B?.creatorId].filter(Boolean) as string[];
      if (ids.length) {
        for (const t of ['creators', 'channels', 'credit_entries', 'credit_accounts', 'projects', 'project_inputs', 'project_turns', 'jobs']) {
          const col = t === 'creators' ? 'id' : 'creator_id';
          const { rows } = await admin.query(`select count(*)::int as n from public.${t} where ${col} = any($1)`, [ids]);
          if (rows[0].n !== 0) throw new Error(`cleanup left ${rows[0].n} rows in ${t}`);
        }
      }
      if ((await testAuthUsers()).length) throw new Error('cleanup left test users in Auth');
    } finally {
      await service?.end().catch(() => {});
      await admin?.end().catch(() => {});
    }
  });

  it('the back end, as service_role through lib/credits, lib/projects and lib/jobs: a grant, a charge, the balance, projects read back, a job', async () => {
    const covers = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);
    expect(made.grantA).toBe(GRANT_MICRO);
    expect(made.chargeA).toBe(-expectedMicroCredits(CHARGE_USD_MICROS, covers));
    // The screening charge of the input sent comes after the charge; the balance read matched grant + charge + screening.
    const { rows } = await admin.query(`select coalesce(sum(micro_credits), 0)::bigint::text as s from public.credit_entries where creator_id = $1 and created_at <= now()`, [A.creatorId]);
    expect(made.balanceA).toBeLessThanOrEqual(GRANT_MICRO + (made.chargeA as number));
    expect(made.balanceA).toBeGreaterThan(0);
    expect(await balance(service, A.creatorId, { env: PROJECT_ENV })).toBe(Number(rows[0].s));
    expect(made.listedA).toEqual([A.projectIds[0]]);
    expect((await listProjects(service, { creatorId: A.creatorId })).map((p) => p.id).sort()).toEqual([...A.projectIds].sort());
    expect(made.jobs).toHaveLength(2);
  });

  it('the catalog: the relations a creator may read are exactly those this test checks', async () => {
    const { rows } = await admin.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','v','m','p') and has_table_privilege('authenticated', c.oid, 'SELECT')
       union
       select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
        where n.nspname = 'public' and a.attnum > 0 and not a.attisdropped and has_column_privilege('authenticated', c.oid, a.attnum, 'SELECT')`,
    );
    expect(rows.map((r) => r.relname).sort()).toEqual(Object.keys(READABLE).sort());
    const all = await admin.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','v','m','p')`);
    const names = all.rows.map((r) => r.relname as string);
    for (const t of NEVER_READABLE) expect(names, t).toContain(t);
    const rls = await admin.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(rls.rows).toEqual([]);
  });

  for (const via of ['Data API', 'SQL'] as const) {
    it(`${via}: A and B each read exactly their own rows of every relation a creator may read, never the other's`, async () => {
      for (const [me, other] of [
        [A, B],
        [B, A],
      ] as const) {
        for (const [table, t] of Object.entries(READABLE)) {
          const expected = await ownKeys(table, me.creatorId);
          if (FILLED_FOR_BOTH.includes(table) || (me === A && FILLED_FOR_A.includes(table))) expect(expected.length, `${table} has rows`).toBeGreaterThan(0);
          let got: string[];
          if (via === 'Data API') {
            const r = await api(`/rest/v1/${table}?select=${t.cols}`, { token: me.token });
            expect({ table, status: r.status }).toEqual({ table, status: 200 });
            got = (r.body as Record<string, unknown>[]).map((row) => String(row[t.key])).sort();
          } else {
            const r = await as('authenticated', me.authId, (c) => c.query(`select ${t.key}::text as k from public.${table}`));
            got = r.rows.map((row) => row.k as string).sort();
          }
          expect({ table, got }).toEqual({ table, got: expected });
          const others = await ownKeys(table, other.creatorId);
          for (const k of others) expect(got, `${table}: the other creator's row`).not.toContain(k);
        }
        // Asking for the other's project, balance and entries by id gives nothing.
        if (via === 'Data API') {
          for (const path of [
            `/rest/v1/projects?select=id&id=eq.${other.projectIds[0]}`,
            `/rest/v1/credit_balances?select=micro_credits&creator_id=eq.${other.creatorId}`,
            `/rest/v1/credit_entries?select=id&creator_id=eq.${other.creatorId}`,
            `/rest/v1/creators?select=id&user_id=eq.${other.authId}`,
          ]) {
            const r = await api(path, { token: me.token });
            expect({ path: path.split('?')[0], status: r.status, body: r.body }).toEqual({ path: path.split('?')[0], status: 200, body: [] });
          }
        } else {
          // The view's helper is SECURITY INVOKER: called for the other creator it sees none of their entries.
          const r = await as('authenticated', me.authId, (c) =>
            c.query(`select credits_read.due_unexpired($1, now())::text as due, (select count(*)::int from public.credit_entries where creator_id = $1) as n`, [other.creatorId]),
          );
          expect(r.rows[0]).toEqual({ due: '0', n: 0 });
        }
      }
      // The balance A reads through the view is the balance the library computes.
      const view = await api(`/rest/v1/credit_balances?select=micro_credits`, { token: A.token });
      expect(view.body).toEqual([{ micro_credits: await balance(service, A.creatorId, { env: PROJECT_ENV }) }]);
    });
  }

  it('a creator reads no money table, no cost or rate column, and writes nothing (Data API and SQL)', async () => {
    const me = { token: A.token };
    for (const table of NEVER_READABLE) {
      expectDenied(await api(`/rest/v1/${table}?select=*&limit=1`, me), `api ${table}`);
      expect({ table, code: await sqlDenied('authenticated', A.authId, `select 1 from public.${table} limit 1`) }).toEqual({ table, code: '42501' });
    }
    // Every column a creator may not read, found from the catalog, includes the named secret ones, and each is refused.
    for (const table of Object.keys(SECRET_COLUMNS)) {
      const { rows } = await admin.query(
        `select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
           and not has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT') order by 1`,
        [`public.${table}`],
      );
      const hidden = rows.map((r) => r.attname as string);
      for (const col of SECRET_COLUMNS[table]) expect(hidden, `${table}.${col} hidden`).toContain(col);
      for (const col of hidden) {
        expectDenied(await api(`/rest/v1/${table}?select=${col}&limit=1`, me), `api ${table}.${col}`);
        expect({ col, code: await sqlDenied('authenticated', A.authId, `select ${col} from public.${table} limit 1`) }).toEqual({ col, code: '42501' });
      }
      // So `select=*` is refused too: a page must name the columns it reads.
      expectDenied(await api(`/rest/v1/${table}?select=*&limit=1`, me), `api ${table} *`);
    }
    // Writes, through the Data API and in SQL.
    const writes: [string, { method: string; body?: unknown }][] = [
      [`/rest/v1/credit_entries`, { method: 'POST', body: { creator_id: A.creatorId, kind: 'purchase', micro_credits: 1_000_000_000 } }],
      [`/rest/v1/projects`, { method: 'POST', body: { creator_id: A.creatorId } }],
      [`/rest/v1/creators`, { method: 'POST', body: { user_id: A.authId } }],
      [`/rest/v1/creators?id=eq.${A.creatorId}`, { method: 'PATCH', body: { has_active_plan: false } }],
      [`/rest/v1/projects?id=eq.${A.projectIds[0]}`, { method: 'PATCH', body: { title: 'changed' } }],
      [`/rest/v1/projects?id=eq.${A.projectIds[0]}`, { method: 'DELETE' }],
      [`/rest/v1/credit_entries?creator_id=eq.${A.creatorId}`, { method: 'DELETE' }],
      [`/rest/v1/channels?creator_id=eq.${A.creatorId}`, { method: 'DELETE' }],
    ];
    for (const [path, init] of writes) expectDenied(await api(path, me, init), `${init.method} ${path.split('?')[0]}`);
    for (const sql of [
      `insert into public.credit_entries (creator_id, kind, micro_credits) values ('${A.creatorId}', 'purchase', 1)`,
      `insert into public.projects (creator_id) values ('${A.creatorId}')`,
      `update public.creators set has_active_plan = false`,
      `update public.projects set title = 'changed'`,
      `delete from public.projects`,
      `delete from public.credit_entries`,
      `truncate public.credit_entries`,
    ]) {
      expect({ sql, code: await sqlDenied('authenticated', A.authId, sql) }).toEqual({ sql, code: '42501' });
    }
    // Nothing changed.
    const { rows } = await admin.query(`select has_active_plan from public.creators where id = $1`, [A.creatorId]);
    expect(rows).toEqual([{ has_active_plan: true }]);
  });

  it('the private schemas and the service-only functions are out of reach of anon and a creator', async () => {
    for (const schema of PRIVATE_SCHEMAS) {
      for (const who of ['anon', { token: A.token }, 'service'] as const) {
        const r = await api(`/rest/v1/anything?select=*`, who, { profile: schema });
        expect({ schema, status: r.status, code: r.code }).toEqual({ schema, status: 406, code: 'PGRST106' });
      }
      const usable = await admin.query(`select has_schema_privilege('anon', $1, 'USAGE') as anon, has_schema_privilege('authenticated', $1, 'USAGE') as authn`, [schema]);
      // credits_read holds only the balance view's two SECURITY INVOKER helpers, usable by authenticated by design.
      expect({ schema, ...usable.rows[0] }).toEqual({ schema, anon: false, authn: schema === 'credits_read' });
    }
    // Every function in a private schema: none SECURITY DEFINER, all owned by the migrating role; none executable by
    // anon; by authenticated only the two credits_read helpers.
    const { rows: fns } = await admin.query(
      `select n.nspname, p.proname, p.oid::regprocedure::text as sig, p.prosecdef, pg_get_userbyid(p.proowner) as owner,
              has_function_privilege('anon', p.oid, 'EXECUTE') as anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') as authn
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any($1)`,
      [INVOKER_SCHEMAS],
    );
    expect(fns.length).toBeGreaterThan(10);
    for (const f of fns) {
      expect({ f: f.sig, secdef: f.prosecdef, owner: f.owner, anon: f.anon }).toEqual({ f: f.sig, secdef: false, owner: 'postgres', anon: false });
      expect({ f: f.sig, authn: f.authn }).toEqual({ f: f.sig, authn: f.nspname === 'credits_read' });
    }
    const { rows: pubFns } = await admin.query(`select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
    expect(pubFns[0].n).toBe(0);
    // Calling one: the job history (ops_private) as a creator and as anon; through the Data API it does not exist.
    for (const role of ['anon', 'authenticated'] as const) {
      expect(await sqlDenied(role, A.authId, `select ops_private.job_history('${made.jobs[0]}')`)).toBe('42501');
      expect(await sqlDenied(role, A.authId, `select * from credits_private.refuse_change()`)).toBe('42501');
    }
    const rpc = await api(`/rest/v1/rpc/job_history`, { token: A.token }, { method: 'POST', body: { p_job: made.jobs[0] } });
    expect(rpc.status).toBe(404);
  });

  it('REQ-TECH-94 on the real project: the agents\' door works for an issued credential, through the pooler; the login reads no table, no Auth or vault secret, writes nothing; every read recorded; revoked, it cannot sign in', async () => {
    // The door's functions: SECURITY DEFINER, owned by postgres, empty search_path; executable by the reading group only.
    const { rows: door } = await admin.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('anon', p.oid, 'EXECUTE') as anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') as authn,
              has_function_privilege('service_role', p.oid, 'EXECUTE') as service, has_function_privilege('viralfarm_team_reader', p.oid, 'EXECUTE') as reader
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'team_reads' order by 1`,
    );
    expect(door.map((f) => f.proname)).toEqual(['alerts', 'charges', 'find_creator', 'logs', 'project_content', 'record', 'reports']);
    for (const f of door) {
      expect({ f: f.proname, secdef: f.prosecdef, owner: f.owner, path: f.proconfig, anon: f.anon, authn: f.authn, service: f.service })
        .toEqual({ f: f.proname, secdef: true, owner: 'postgres', path: ['search_path=""'], anon: false, authn: false, service: false });
      expect({ f: f.proname, reader: f.reader }).toEqual({ f: f.proname, reader: f.proname !== 'record' });
    }
    const { rows: group } = await admin.query(`select rolcanlogin, rolsuper, rolbypassrls, rolcreaterole from pg_roles where rolname = 'viralfarm_team_reader'`);
    expect(group).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false }]);

    const name = `remote_${randomBytes(3).toString('hex')}`;
    const ownerClient = await admin.connect();
    let issued: { roleName: string; password: string };
    try {
      issued = await issueAccess(ownerClient as unknown as pg.Client, { name, memberUserId: B.authId, memberEmail: B.email, issuedBy: 'tests/supabase-remote.spec.ts' });
    } finally {
      ownerClient.release();
    }
    try {
      const u = new URL(cfg().db);
      const login = decodeURIComponent(u.username);
      u.username = encodeURIComponent(`${issued.roleName}${login.includes('.') ? login.slice(login.indexOf('.')) : ''}`);
      u.password = encodeURIComponent(issued.password);
      const url = u.toString();
      // Reads work, through the session pooler, with the certificate checked.
      const alerts = await runRead(url, { what: 'alerts', creator: A.creatorId });
      expect(Array.isArray(alerts)).toBe(true);
      const logs = await runRead(url, { what: 'logs', creator: A.creatorId });
      expect(logs.some((l) => l.kind === 'turn')).toBe(true);
      // Recorded: who (the team member it was issued to), what, about whom, when.
      const rec = await admin.query(`select actor_user_id, action, detail from public.team_actions where actor_user_id = $1 order by id`, [B.authId]);
      expect(rec.rows.map((r) => r.action)).toEqual(['agent_alerts', 'agent_logs']);
      expect(rec.rows[0].detail).toMatchObject({ via: 'agent', role: issued.roleName });
      // As that login: no table of ours, no Auth user, no vault secret, no storage object, no credential; no write.
      const c = new pg.Client({ connectionString: url, ssl: remoteSsl(url) });
      await c.connect();
      const code = (q: string) => c.query(q).then(() => 'ok', (e) => (e as { code?: string }).code);
      try {
        for (const q of ['select 1 from public.credit_entries limit 1', 'select 1 from public.creators limit 1', 'select 1 from public.team_actions limit 1',
          'select 1 from public.payments_customers limit 1', 'select 1 from team_private.agent_credentials limit 1', 'select 1 from auth.users limit 1',
          'select 1 from vault.decrypted_secrets limit 1', 'select 1 from vault.secrets limit 1', 'select 1 from storage.objects limit 1', 'select 1 from pg_authid limit 1',
          `insert into public.alerts (kind) values ('x')`, `delete from public.creators where false`, `create table public.x_agent (a int)`,
          `select team_reads.record('x', null, '{}')`, `select * from team_logs.log_lines('${A.creatorId}')`, 'set role service_role', 'set role postgres']) {
          expect({ q, code: await code(q) }).toEqual({ q, code: '42501' });
        }
      } finally {
        await c.end().catch(() => {});
      }
    } finally {
      const oc = await admin.connect();
      try {
        const r = await revokeAccess(oc as unknown as pg.Client, { name });
        expect(r).toMatchObject({ revoked: true, dropped: true });
        await oc.query(`delete from team_private.agent_credentials where role_name = $1`, [issued.roleName]);
      } finally {
        oc.release();
      }
    }
    expect((await admin.query(`select 1 from pg_roles where rolname = $1`, [issued.roleName])).rows).toEqual([]);
  }, 120_000);

  it('the tables added for payments claims, render slots and container records: RLS on, no policy, no privilege at all for anon or authenticated, only what their scripts give service_role', async () => {
    const PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
    for (const [table, serviceHas] of Object.entries(TEAM_ONLY_SINCE_DAY_2)) {
      const { rows } = await admin.query(
        `select c.relrowsecurity as rls, (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies,
                (select count(*)::int from pg_attribute a where a.attrelid = c.oid and a.attacl is not null) as column_grants
           from pg_class c where c.oid = $1::regclass`,
        [`public.${table}`],
      );
      expect({ table, ...rows[0] }).toEqual({ table, rls: true, policies: 0, column_grants: 0 });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const held: string[] = [];
        for (const p of PRIVS) if ((await admin.query(`select has_table_privilege($1, $2::regclass, $3) as h`, [role, `public.${table}`, p])).rows[0].h) held.push(p);
        expect({ table, role, held: held.sort() }).toEqual({ table, role, held: role === 'service_role' ? [...serviceHas].sort() : [] });
      }
      // A creator's write through the Data API and in SQL is refused, as is a visitor's.
      expectDenied(await api(`/rest/v1/${table}`, { token: A.token }, { method: 'POST', body: {} }), `api insert ${table}`);
      expectDenied(await api(`/rest/v1/${table}`, 'anon', { method: 'POST', body: {} }), `anon api insert ${table}`);
      expect({ table, code: await sqlDenied('authenticated', A.authId, `delete from public.${table}`) }).toEqual({ table, code: '42501' });
    }
    // The render-slot and voice-attempt sequences and functions: service_role only.
    for (const seq of ['public.render_slot_claims_id_seq', 'public.voice_attempts_id_seq']) {
      for (const role of ['anon', 'authenticated']) {
        const { rows } = await admin.query(
          `select has_sequence_privilege($1, $2, 'USAGE') as u, has_sequence_privilege($1, $2, 'SELECT') as s, has_sequence_privilege($1, $2, 'UPDATE') as w`,
          [role, seq],
        );
        expect({ seq, role, ...rows[0] }).toEqual({ seq, role, u: false, s: false, w: false });
      }
    }
    // 20261205160000_model_call_seen_usage.sql: the new columns of credit_model_calls are as closed as the table (no
    // column grant to anyone), and its guard (credits_private) is executable by no API role.
    const { rows: mcCols } = await admin.query(
      `select a.attname from pg_attribute a where a.attrelid = 'public.credit_model_calls'::regclass and a.attnum > 0 and not a.attisdropped
          and a.attname in ('proxy_instance', 'seen_usage', 'seen_at', 'partial', 'topup_entry_id', 'topup_cost_usd_micros') and a.attacl is null order by 1`,
    );
    expect(mcCols.map((r) => r.attname)).toEqual(['partial', 'proxy_instance', 'seen_at', 'seen_usage', 'topup_cost_usd_micros', 'topup_entry_id']);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const { rows } = await admin.query(`select has_function_privilege($1, 'credits_private.credit_model_calls_guard()', 'EXECUTE') as x`, [role]);
      expect({ role, x: rows[0].x }).toEqual({ role, x: false });
    }
    const { rows: fns } = await admin.query(
      `select p.oid::regprocedure::text as sig, has_function_privilege('service_role', p.oid, 'EXECUTE') as service
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('render_slots_private', 'container_runs_private') order by 1`,
    );
    expect(fns).toEqual([
      { sig: 'container_runs_private.guard()', service: false },
      { sig: 'container_runs_private.refuse_truncate()', service: false },
      { sig: 'render_slots_private.leave(uuid)', service: true },
      { sig: 'render_slots_private.take(text,uuid,text,integer,integer,uuid,uuid,boolean)', service: true },
    ]);
    const { rows: vfns } = await admin.query(
      `select p.oid::regprocedure::text as sig, has_function_privilege('service_role', p.oid, 'EXECUTE') as service
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'voice_attempts_private' order by 1`,
    );
    expect(vfns).toEqual([
      { sig: 'voice_attempts_private.guard()', service: false },
      { sig: 'voice_attempts_private.refuse_truncate()', service: false },
    ]);
    expect(await sqlDenied('authenticated', A.authId, `select * from render_slots_private.take('render', gen_random_uuid(), 'x', 1, 1)`)).toBe('42501');
    expect(await sqlDenied('anon', null, `select render_slots_private.leave(gen_random_uuid())`)).toBe('42501');
  });

  it('anon reads nothing and writes nothing (Data API and SQL)', async () => {
    const { rows } = await admin.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','v','m','p') order by 1`);
    expect(rows.length).toBeGreaterThanOrEqual(31);
    for (const { relname } of rows) {
      expectDenied(await api(`/rest/v1/${relname}?select=*&limit=1`, 'anon'), `anon api ${relname}`);
      expect({ relname, code: await sqlDenied('anon', null, `select 1 from public.${relname} limit 1`) }).toEqual({ relname, code: '42501' });
    }
    expectDenied(await api(`/rest/v1/creators`, 'anon', { method: 'POST', body: { user_id: randomUUID() } }), 'anon insert');
    // A forged-looking request: the publishable key with no user, asking for A's rows by id.
    expectDenied(await api(`/rest/v1/projects?select=id&id=eq.${A.projectIds[0]}`, 'anon'), 'anon by id');
  });

  it('the secret key, as service_role through the Data API: reads what the back end needs, still cannot delete', async () => {
    const r = await api(`/rest/v1/credit_entries?select=id,provider_cost_usd_micros&creator_id=eq.${A.creatorId}`, 'service');
    expect(r.status).toBe(200);
    expect((r.body as unknown[]).length).toBe((await ownKeys('credit_entries', A.creatorId)).length);
    const both = await api(`/rest/v1/projects?select=id&creator_id=in.(${A.creatorId},${B.creatorId})`, 'service');
    expect((both.body as unknown[]).length).toBe(A.projectIds.length + B.projectIds.length);
    for (const path of [`/rest/v1/projects?id=eq.${A.projectIds[0]}`, `/rest/v1/credit_entries?creator_id=eq.${A.creatorId}`]) {
      expectDenied(await api(path, 'service', { method: 'DELETE' }), `service DELETE ${path.split('?')[0]}`);
    }
    // And in SQL, as service_role: no delete or truncate either; the triggers refuse an update of an entry.
    expect(await sqlDenied('service_role', null, `delete from public.credit_entries where creator_id = '${A.creatorId}'`)).toBe('42501');
    expect(await sqlDenied('service_role', null, `truncate public.projects`)).toBe('42501');
    const upd = await sqlDenied('service_role', null, `update public.credit_entries set micro_credits = 0 where creator_id = '${A.creatorId}'`);
    expect(upd).not.toBe('allowed');
  });

  it('a deleted project (REQ-PROD-78): its creator reads none of its rows; its content is removable only when its removal is named; the charges stay', async () => {
    const root = tempDir('remote-del');
    const store = new LocalDirProjectStore(`${root}/store`);
    // A project of A's worked through one turn with a video. A worker claims the oldest work waiting (A's first project's
    // input waits too), so it runs until THIS project has its video.
    const sessions = new PostgresSessionRecordStore(service);
    const video = async (c: Parameters<Parameters<ScriptedRunner['then']>[0]>[0]) => {
      c.write('film/film.js', 'f');
      await c.modelCall(4_000);
      await c.save('s');
      await c.render('o.mp4', fakeMp4(`del-${randomUUID()}`));
      return { kind: 'video' as const, mp4Path: 'o.mp4', summary: 's' };
    };
    const runner = new ScriptedRunner(service, sessions).then(video, video, video);
    const { projectId } = await createProject(service, { creatorId: A.creatorId, title: 'remote deletion test' });
    A.projectIds.push(projectId);
    await sendInput({ db: service, store, screener: new StandInScreener(service), env: PROJECT_ENV }, { projectId, creatorId: A.creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
    const worker = new ProjectWorker({ pool: service, store, runner, sessions, workRoot: `${root}/work`, workerId: 'remote-del', frames: standInFrames, env: PROJECT_ENV, creatorId: A.creatorId });
    for (let i = 0; i < 3; i++) {
      const r = await worker.runOnce();
      if ((r as { projectId?: string }).projectId === projectId) { expect(r).toMatchObject({ outcome: 'video' }); break; }
    }
    const readAll = async () => {
      const out: Record<string, number> = {};
      for (const [t, col] of [['projects', 'id'], ['project_inputs', 'project_id'], ['project_turns', 'project_id'], ['project_code_versions', 'project_id'], ['project_files', 'project_id']]) {
        const r = await api(`/rest/v1/${t}?select=${col}&${col}=eq.${projectId}`, { token: A.token });
        expect({ t, status: r.status }).toEqual({ t, status: 200 });
        out[t] = (r.body as unknown[]).length;
      }
      return out;
    };
    const before = await readAll();
    expect(Object.entries(before).filter(([, n]) => n === 0)).toEqual([]);
    const entriesBefore = (await admin.query(`select count(*)::int as n, coalesce(sum(micro_credits), 0)::text as s from public.credit_entries where project_id = $1`, [projectId])).rows[0];
    await deleteProject({ db: service, store, env: PROJECT_ENV }, { projectId, creatorId: A.creatorId, deletedBy: A.authId });
    expect(await readAll()).toEqual({ projects: 0, project_inputs: 0, project_turns: 0, project_code_versions: 0, project_files: 0 });
    // service_role: a deleted project's code versions cannot be removed without naming the removal
    expect(await sqlDenied('service_role', null, `delete from public.project_code_versions where project_id = '${projectId}'`)).toBe('42501');
    expect(await sqlDenied('service_role', null, `delete from public.project_code_versions where project_id = '${A.projectIds[0]}'`)).not.toBe('allowed');
    // removal, as service_role through lib/projects: the content goes, the charges stay
    expect(await removeProjectContent({ db: service, store }, projectId)).toBe('done');
    const left = (await admin.query(
      `select (select count(*)::int from public.project_code_versions where project_id = $1) as versions,
              (select count(*)::int from public.project_session_entries where project_id = $1) as record,
              (select count(*)::int from public.project_files where project_id = $1 and purged_at is null) as unpurged`,
      [projectId],
    )).rows[0];
    expect(left).toEqual({ versions: 0, record: 0, unpurged: 0 });
    expect((await admin.query(`select count(*)::int as n, coalesce(sum(micro_credits), 0)::text as s from public.credit_entries where project_id = $1`, [projectId])).rows[0]).toEqual(entriesBefore);
    // the team's records: closed to A
    for (const t of ['team_actions', 'alert_resolutions']) expectDenied(await api(`/rest/v1/${t}?select=*&limit=1`, { token: A.token }), `api ${t}`);
  });
});
