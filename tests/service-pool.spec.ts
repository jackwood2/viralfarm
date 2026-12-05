// lib/db's servicePool: the one pool every back-end entry point uses (the Verifier's finding of
// docs/verification/day2-2026-12-05.md, section 5: a back-end code path that forgets `set role` runs as the owner on
// the remote database, and a session-level `set` leaks through a transaction pooler).
//
// 1. A source scan: no pool or client is created any other way in the entry points (web/server, web/app, tools/worker,
//    tools/ops), and each of them takes its pool from lib/db. tools/studio is exempt (a local test tool that refuses the
//    remote database); tools/wait-for-db.mjs is a local `select 1`.
// 2. On the local Postgres, logged in as a NOINHERIT role that is only a member of service_role (so it can do nothing
//    itself, as the web tests' login): every statement runs as service_role, nothing is set for the session, a
//    commit-time failure reaches the caller, an error leaves the connection usable, savepoints outside a transaction are
//    refused as Postgres refuses them, and lib/credits' atomically works through it.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { servicePool, SERVICE_ROLE } from '../lib/db';
import { atomically } from '../lib/credits/db';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe('servicePool: the only pool of the back-end entry points', () => {
  it('no entry point creates a pg Pool or Client itself, or subclasses one; each takes its pool from lib/db', () => {
    const scanned = ['web/server', 'web/app', 'web/proxy.ts', 'tools/worker', 'tools/ops']
      .flatMap((p) => (fs.statSync(path.join(ROOT, p)).isDirectory() ? files(path.join(ROOT, p)) : [path.join(ROOT, p)]));
    expect(scanned.length).toBeGreaterThan(10);
    const made = /\bnew\s+(?:pg\s*\.\s*)?(?:Pool|Client)\s*\(|\bextends\s+(?:pg\s*\.\s*)?(?:Pool|Client)\b|\bpg\s*\.\s*(?:Pool|Client)\s*\(|from\s+['"]pg-pool['"]/;
    const offenders = scanned.filter((f) => made.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
    for (const entry of ['web/server/db.ts', 'tools/worker/run-worker.ts', 'tools/ops/run-scheduler.ts']) {
      expect(fs.readFileSync(path.join(ROOT, entry), 'utf8'), entry).toMatch(/import\s*\{[^}]*\bservicePool\b[^}]*\}\s*from\s*['"][./@a-z]*\/db['"]/);
    }
    // the helper itself sets nothing for the session: only `set local`
    const helper = fs.readFileSync(path.join(ROOT, 'lib/db/service-pool.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(helper).not.toMatch(/['"`]\s*set\s+role\b/i);
    expect(helper).not.toMatch(/['"`]\s*set\s+session\b/i);
    expect(helper).toMatch(/set local role/);
  });
});

let t: LedgerTestDb;
let loginUrl: string;
let login: string;

beforeAll(async () => {
  t = await createLedgerTestDb('svcpool', { poolSize: 4 });
  login = `vf_svcpool_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  // a table whose unique key is checked only at commit, to prove a commit-time failure reaches the caller
  await t.pool.query(`create table public.svcpool_deferred (k int, constraint svcpool_k unique (k) deferrable initially deferred)`);
  await t.pool.query(`grant select, insert on public.svcpool_deferred to ${SERVICE_ROLE}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
}, 60_000);

afterAll(async () => {
  if (t) {
    await t.pool.query(`drop table if exists public.svcpool_deferred`).catch(() => {});
    await t.drop();
    const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await a.connect();
    await a.query(`drop role if exists ${login}`).catch(() => {});
    await a.end();
  }
});

/** A statement sent straight to the connection, past the helper's wrapping: what the SESSION is. */
async function raw(client: pg.PoolClient, sql: string) {
  return (pg.Client.prototype.query as (s: string) => Promise<pg.QueryResult>).call(client, sql);
}

describe('servicePool on Postgres', () => {
  it('every statement runs as service_role, never as the login, and the session itself is never switched', async () => {
    const pool = servicePool(loginUrl, { max: 2 });
    try {
      const who = await pool.query(`select current_user, session_user`);
      expect(who.rows[0]).toEqual({ current_user: SERVICE_ROLE, session_user: login });
      // the login alone cannot read a thing (NOINHERIT): what works, worked as service_role
      const c0 = await pool.connect();
      try {
        await expect(raw(c0, `select count(*) from public.projects`)).rejects.toThrow(/permission denied/);
      } finally {
        c0.release();
      }
      // many at once, through both connections
      const all = await Promise.all(Array.from({ length: 40 }, (_, i) => pool.query(`select current_user as u, $1::int as i`, [i])));
      expect(new Set(all.map((r) => r.rows[0].u))).toEqual(new Set([SERVICE_ROLE]));
      expect(all.map((r) => r.rows[0].i)).toEqual(Array.from({ length: 40 }, (_, i) => i));
      // the session's own role and settings are untouched after all of that
      const c = await pool.connect();
      try {
        expect((await raw(c, `select current_user, current_setting('role') as role`)).rows[0]).toEqual({ current_user: login, role: 'none' });
        expect((await raw(c, `select pg_catalog.txid_current_if_assigned() is null as idle, (select count(*) from pg_stat_activity where pid = pg_backend_pid() and state = 'idle in transaction')::int as open`)).rows[0].open).toBe(0);
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('a transaction the caller begins runs as service_role throughout, and the role ends with it', async () => {
    const pool = servicePool(loginUrl, { max: 1 });
    try {
      const c = await pool.connect();
      try {
        await c.query('begin isolation level read committed');
        expect((await c.query(`select current_user`)).rows[0].current_user).toBe(SERVICE_ROLE);
        await c.query('savepoint s1');
        expect((await c.query(`select current_user`)).rows[0].current_user).toBe(SERVICE_ROLE);
        await c.query('rollback to savepoint s1');
        await c.query('release savepoint s1');
        await c.query('commit');
        expect((await raw(c, `select current_user`)).rows[0].current_user).toBe(login);
        // and again with a comment before the begin, and `start transaction`
        await c.query('-- a comment\n  START TRANSACTION');
        expect((await c.query(`select current_user`)).rows[0].current_user).toBe(SERVICE_ROLE);
        await c.query('rollback');
        expect((await raw(c, `select current_setting('role') as r`)).rows[0].r).toBe('none');
      } finally {
        c.release();
      }
      // lib/credits' transaction helper on the pool and on a client outside a transaction
      expect(await atomically(pool, async (tx) => (await tx.query(`select current_user as u`)).rows[0].u)).toBe(SERVICE_ROLE);
      const c2 = await pool.connect();
      try {
        expect(await atomically(c2, async (tx) => (await tx.query(`select current_user as u`)).rows[0].u)).toBe(SERVICE_ROLE);
      } finally {
        c2.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('a failure at commit reaches the caller; an error leaves the connection usable; a savepoint outside a transaction is refused', async () => {
    const pool = servicePool(loginUrl, { max: 1 });
    try {
      await expect(pool.query(`insert into public.svcpool_deferred (k) values (1), (1)`)).rejects.toThrow(/svcpool_k|duplicate/);
      expect((await pool.query(`select count(*)::int as n from public.svcpool_deferred`)).rows[0].n).toBe(0);
      await expect(pool.query(`select 1/0`)).rejects.toThrow(/division by zero/);
      expect((await pool.query(`select 2 as two`)).rows[0].two).toBe(2);
      await expect(pool.query(`savepoint lonely`)).rejects.toMatchObject({ code: '25P01' });
      // callback form (pg-pool's own query uses it)
      const viaCallback = await new Promise<string>((resolve, reject) => pool.query(`select current_user as u`, (e: Error | null, r: pg.QueryResult) => (e ? reject(e) : resolve(r.rows[0].u))));
      expect(viaCallback).toBe(SERVICE_ROLE);
    } finally {
      await pool.end();
    }
  });

  it('a login that cannot become service_role gets an error, never a statement run as itself', async () => {
    const other = `vf_svcpool_x_${randomBytes(3).toString('hex')}`;
    const pw = randomBytes(10).toString('hex');
    await t.pool.query(`create role ${other} login password '${pw}'`);
    await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${other}`);
    const u = new URL(t.url);
    u.username = other;
    u.password = pw;
    const pool = servicePool(u.toString(), { max: 1 });
    try {
      await expect(pool.query(`select current_user`)).rejects.toThrow(/permission denied to set role|must be able to SET ROLE/);
      const c = await pool.connect();
      try {
        await c.query('begin');
        await expect(c.query(`select current_user`)).rejects.toThrow(/current transaction is aborted/);
        await c.query('rollback');
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
      await t.pool.query(`drop role ${other}`).catch(() => {});
    }
  });
});
