// REQ-TECH-94 (decisions 116, 121): the team's own coding agents read what is needed to debug a creator's problem, and
// nothing more.
//
// RTM: the tool returns a creator's alerts, reports, turn and tool records, charges and logs; its database role cannot
// write or read anything else; content is returned only by project on request; every read is recorded; a creator's
// credentials get nothing from it.
//
// On a throwaway local Postgres with every migration: a team member's credential issued by tools/support/access.ts (the
// owner's tool), then every read made AS that login, through tools/support/reads.ts and once through the command line.
// The same against the real project: SUPABASE_REMOTE_TESTS=1 (the last describe).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { createLedgerTestDb, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { teamFixture, MARK, type TeamFixture } from './helpers/team-fixture';
import { issueAccess, revokeAccess } from '../tools/support/access';
import { runRead, statementFor } from '../tools/support/reads';

const ROOT = path.resolve(__dirname, '..');
let t: LedgerTestDb;
let owner: pg.Client;
let fx: TeamFixture;
const name = `t94_${randomBytes(4).toString('hex')}`;
const member = randomUUID();
let url = '';

const asReader = async <T>(fn: (c: pg.Client) => Promise<T>, u = url): Promise<T> => {
  const c = new pg.Client({ connectionString: u });
  await c.connect();
  try { return await fn(c); } finally { await c.end().catch(() => {}); }
};
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e as { code?: string }).code ?? String(e));

beforeAll(async () => {
  t = await createLedgerTestDb('tech94');
  owner = new pg.Client({ connectionString: t.url });
  await owner.connect();
  const { creatorId } = await newCreator(t.pool);
  fx = await teamFixture(owner, creatorId);
  const issued = await issueAccess(owner, { name, memberUserId: member, memberEmail: 'helper@example.com', issuedBy: 'test owner' });
  const u = new URL(t.url);
  u.username = issued.roleName;
  u.password = issued.password;
  url = u.toString();
}, 120_000);

afterAll(async () => {
  await revokeAccess(owner, { name }).catch(() => {});
  await owner?.end();
  await t?.drop();
});

describe('REQ-TECH-94: what the door returns, and that every read is recorded', () => {
  it('find, alerts, reports, turns, tools, logs and charges, as the team member\'s own login; each recorded (who, what, when)', async () => {
    const found = await runRead(url, { what: 'find', query: fx.creatorId });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ creator_id: fx.creatorId, blocked: false });
    const alerts = await runRead(url, { what: 'alerts', creator: fx.creatorId });
    expect(alerts.map((a) => Number(a.alert_id))).toEqual([fx.alertId]);
    expect(await runRead(url, { what: 'reports', creator: fx.creatorId })).toEqual([]); // REQ-PROD-81 not built: none exist
    const turns = await runRead(url, { what: 'turns', creator: fx.creatorId });
    expect(turns.map((r) => [r.kind, r.outcome, Number(r.duration_ms)])).toEqual([['turn', 'video', 38_000], ['turn', 'failed', 5_000]]);
    expect(turns[1].detail).toMatchObject({ error: 'render tool: ffmpeg exited 1', ours: true });
    const tools = await runRead(url, { what: 'tools', creator: fx.creatorId, project: fx.projectId });
    expect(tools.map((r) => [r.kind, r.name, r.outcome, r.duration_ms === null ? null : Number(r.duration_ms)])).toEqual([
      ['model_call', 'claude-test', 'charged', 1000],
      ['tool', 'write_file', 'ok', 2000],
      ['tool', 'render', 'error', 3000],
      ['command', 'command 1', 'exit 0', 1200],
    ]);
    const logs = await runRead(url, { what: 'logs', creator: fx.creatorId });
    expect(new Set(logs.map((r) => r.kind))).toEqual(new Set(['turn', 'tool', 'command', 'model_call', 'alert']));
    const charges = await runRead(url, { what: 'charges', creator: fx.creatorId });
    expect(charges.map((c) => [c.kind, Number(c.micro_credits), Number(c.provider_cost_usd_micros)])).toEqual([['model', -3_000_000, 1500]]);

    // Without asking for a project's content, none of it: no creator text, tool input, command, what was shown, reasoning.
    const all = JSON.stringify([found, alerts, turns, tools, logs, charges]);
    for (const m of Object.values(MARK)) expect(all).not.toContain(m);

    const rec = await owner.query(`select actor_user_id, actor_email, action, creator_id, detail, at from team_actions where actor_user_id = $1 order by id`, [member]);
    expect(rec.rows.map((r) => r.action)).toEqual(['agent_find_creator', 'agent_alerts', 'agent_reports', 'agent_logs', 'agent_logs', 'agent_logs', 'agent_charges']);
    for (const r of rec.rows) {
      expect(r).toMatchObject({ actor_email: 'helper@example.com', creator_id: fx.creatorId, detail: { via: 'agent', role: `vf_agent_${name}` } });
      expect(r.at).toBeInstanceOf(Date);
    }
  });

  it('one project\'s content only when asked for, by project; the asking is recorded', async () => {
    const content = await runRead(url, { what: 'content', creator: fx.creatorId, project: fx.projectId });
    const text = JSON.stringify(content);
    for (const m of Object.values(MARK)) expect(text).toContain(m);
    expect(new Set(content.map((r) => r.part))).toEqual(new Set(['project', 'input', 'record', 'log']));
    // Another creator's project under this creator's id: refused, nothing returned.
    const { creatorId: other } = await newCreator(t.pool);
    await expect(runRead(url, { what: 'content', creator: other, project: fx.projectId })).rejects.toMatchObject({ code: 'P0002' });
    const last = await owner.query(`select action, detail from team_actions where actor_user_id = $1 and action = 'agent_project_content'`, [member]);
    expect(last.rows).toHaveLength(1);
    expect(last.rows[0].detail).toMatchObject({ project: fx.projectId });
  });

  it('the command line prints JSON and changes nothing; its only statements are the door\'s functions', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'support', 'team-read.ts'), 'alerts', fx.creatorId], {
      cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, VF_TEAM_DB_URL: url }, timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.read).toBe('alerts');
    expect(out.rows.map((a: { alert_id: number }) => Number(a.alert_id))).toEqual([fx.alertId]);
    expect(r.stdout + r.stderr).not.toContain(new URL(url).password);
    // Every statement the tool can send is a select of a team_reads function; the source holds no other SQL.
    for (const what of ['find', 'alerts', 'reports', 'charges', 'turns', 'tools', 'logs', 'content'] as const) {
      const s = statementFor({ what, query: 'x@example.com', creator: fx.creatorId, project: fx.projectId } as never);
      expect(s.text).toMatch(/^select \* from team_reads\.[a-z_]+\(\$1(, \$2)?(, \$3)?\)$/);
    }
    const src = fs.readFileSync(path.join(ROOT, 'tools', 'support', 'reads.ts'), 'utf8') + fs.readFileSync(path.join(ROOT, 'tools', 'support', 'team-read.ts'), 'utf8');
    expect(src).not.toMatch(/\b(insert|update|delete|truncate|create|alter|drop|grant)\s+(into|from|table|schema|role|on|\w+\s+set)\b/i);
  }, 90_000);
});

describe('REQ-TECH-94: the login can read nothing else and write nothing', () => {
  it('no table, view or sequence of any schema can be read or written directly; nothing can be created; no other role taken', async () => {
    const rels = (await owner.query(
      `select n.nspname, c.relname, c.relkind,
              (select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attidentity = '' and a.attgenerated = '' order by a.attnum limit 1) as col
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'v', 'p', 'm', 'S') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname not like 'pg_temp%'
        order by 1, 2`,
    )).rows as { nspname: string; relname: string; relkind: string; col: string }[];
    expect(rels.length).toBeGreaterThan(40);
    const readable: string[] = [];
    const writable: string[] = [];
    await asReader(async (c) => {
      for (const r of rels) {
        const q = `"${r.nspname}"."${r.relname}"`;
        if (await code(c.query(`select 1 from ${q} limit 1`)) !== '42501') readable.push(q);
        if (r.relkind === 'S') continue;
        for (const sql of [`insert into ${q} default values`, `update ${q} set "${r.col}" = null where false`, `delete from ${q} where false`, `truncate ${q}`]) {
          const got = await code(c.query(sql));
          // A view that is not updatable refuses before privileges are looked at (55000, 42809): not writable either way.
          const refused = got === '42501' || (r.relkind === 'v' && (got === '55000' || got === '42809'));
          if (!refused) writable.push(`${sql}: ${got}`);
        }
      }
      // Functions it must not call: the recording function, the log lines, any trigger or credits function.
      expect(await code(c.query(`select team_reads.record('x', null, '{}')`))).toBe('42501');
      expect(await code(c.query(`select * from team_logs.log_lines($1)`, [fx.creatorId]))).toBe('42501');
      expect(await code(c.query(`select credits_read.due_unexpired($1, now())`, [fx.creatorId]))).toBe('42501');
      expect(await code(c.query(`create table public.x (a int)`))).toBe('42501');
      expect(await code(c.query(`create schema x`))).toBe('42501');
      expect(await code(c.query(`set role service_role`))).toBe('42501');
      expect(await code(c.query(`set role authenticated`))).toBe('42501');
    });
    expect(readable).toEqual([]);
    expect(writable).toEqual([]);
    // The secret-bearing records in particular (named, so a change of the list above cannot hide them).
    await asReader(async (c) => {
      for (const q of ['team_private.agent_credentials', 'public.payments_customers', 'public.credit_model_calls', 'public.team_actions', 'public.project_session_entries']) {
        expect(await code(c.query(`select * from ${q} limit 1`)), q).toBe('42501');
      }
      expect(await code(c.query(`select rolpassword from pg_authid limit 1`))).toBe('42501');
    });
  }, 120_000);

  it('a creator\'s credentials (authenticated), a visitor (anon) and the server (service_role) cannot use the door', async () => {
    const { rows: u } = await t.pool.query(`select user_id from creators where id = $1`, [fx.creatorId]);
    for (const role of ['authenticated', 'anon', 'service_role']) {
      await owner.query('begin');
      try {
        await owner.query(`set local role ${role}`);
        await owner.query(`select set_config('request.jwt.claim.sub', $1, true)`, [u[0].user_id]);
        expect(await code(owner.query(`select * from team_reads.alerts($1)`, [fx.creatorId])), role).toBe('42501');
      } finally {
        await owner.query('rollback');
      }
    }
  });

  it('a login of the reading group with no credential issued gets nothing; a revoked credential reads nothing, even in an open session', async () => {
    const stray = `vf_agent_stray_${randomBytes(3).toString('hex')}`;
    const pw = randomBytes(12).toString('hex');
    await owner.query(`create role ${stray} login password '${pw}' in role viralfarm_team_reader`);
    try {
      const su = new URL(t.url); su.username = stray; su.password = pw;
      await expect(runRead(su.toString(), { what: 'alerts', creator: fx.creatorId })).rejects.toMatchObject({ code: '42501' });
    } finally {
      await owner.query(`drop role ${stray}`);
    }
    const n2 = `t94r_${randomBytes(3).toString('hex')}`;
    const issued = await issueAccess(owner, { name: n2, memberUserId: randomUUID(), memberEmail: null, issuedBy: 'test owner' });
    const u2 = new URL(t.url); u2.username = issued.roleName; u2.password = issued.password;
    const open = new pg.Client({ connectionString: u2.toString() });
    await open.connect();
    open.on('error', () => {});
    expect((await open.query(`select * from team_reads.alerts($1)`, [fx.creatorId])).rows).toHaveLength(1);
    const r = await revokeAccess(owner, { name: n2 });
    expect(r).toMatchObject({ revoked: true, dropped: true });
    expect(await code(open.query(`select * from team_reads.alerts($1)`, [fx.creatorId]))).not.toBe('ok');
    await open.end().catch(() => {});
    await expect(runRead(u2.toString(), { what: 'alerts', creator: fx.creatorId })).rejects.toBeTruthy();
  });
});
