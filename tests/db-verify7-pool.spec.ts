// Verifier, web-and-fixes pass (2026-12-05, docs/verification/web-and-fixes-2026-12-05.md, fork C): lib/db's
// servicePool (7c6ab58), attacked: where a statement can still run as the login, and what the source scan of
// tests/service-pool.spec.ts does not see.
//
// Local Postgres, logged in (as the web tests and tests/service-pool.spec.ts do) as a NOINHERIT role that is only a member
// of service_role, so that anything run as the login itself is visible as `current_user = <login>`. On Supabase the
// login is `postgres`, the owner: whatever runs as the login there runs with every right.
//
// "FAULT (severity) ..." fails now; "RISK ..." passes and records a weakness.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { servicePool, SERVICE_ROLE } from '../lib/db';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let t: LedgerTestDb;
let loginUrl: string;
let login: string;

beforeAll(async () => {
  t = await createLedgerTestDb('v7c_pool', { poolSize: 4 });
  login = `vf_v7c_pool_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
}, 60_000);

afterAll(async () => {
  if (t) {
    await t.drop();
    const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await a.connect();
    await a.query(`drop role if exists ${login}`).catch(() => {});
    await a.end();
  }
});

describe('servicePool: text the wrapper does not parse', () => {
  it('RISK (medium, latent: no caller sends such text today) a statement text holding several statements: what follows a `commit` inside it runs as the login, not as service_role', async () => {
    const pool = servicePool(loginUrl, { max: 1 });
    try {
      const r = (await pool.query(`select current_user as a; commit; select current_user as b`)) as unknown as pg.QueryResult[];
      const users = r.filter((x) => x.rows?.length).map((x) => x.rows[0]);
      console.log('multi-statement text:', JSON.stringify(users));
      expect(users[0]).toEqual({ a: SERVICE_ROLE });
      expect(users[1]).toEqual({ b: login });
    } finally {
      await pool.end();
    }
  });

  it('RISK (medium, latent) `begin; ...; commit` sent as one text: it runs as the login, and the client then believes a transaction is open, so the NEXT statement on that connection runs unwrapped, as the login', async () => {
    const pool = servicePool(loginUrl, { max: 1 });
    try {
      const r = (await pool.query(`begin; select current_user as u; commit`)) as unknown as pg.QueryResult[];
      const inside = r.find((x) => x.rows?.length)?.rows[0];
      const next = (await pool.query(`select current_user as u`)).rows[0];
      console.log('begin-in-one-text:', JSON.stringify({ inside, next }));
      expect(inside).toEqual({ u: login });
      expect(next).toEqual({ u: login });
    } finally {
      await pool.end();
    }
  });

  it('a lone `set role` or `reset role` from a caller is confined to the statement\'s own transaction (no leak to the next statement)', async () => {
    const pool = servicePool(loginUrl, { max: 1 });
    try {
      await pool.query(`reset role`);
      expect((await pool.query(`select current_user as u`)).rows[0].u).toBe(SERVICE_ROLE);
    } finally {
      await pool.end();
    }
  });
});

describe('the source scan of tests/service-pool.spec.ts', () => {
  // Copied verbatim from tests/service-pool.spec.ts ("no entry point creates a pg Pool or Client itself").
  const made = /\bnew\s+(?:pg\s*\.\s*)?(?:Pool|Client)\s*\(|\bextends\s+(?:pg\s*\.\s*)?(?:Pool|Client)\b|\bpg\s*\.\s*(?:Pool|Client)\s*\(|from\s+['"]pg-pool['"]/;

  it('RISK (low) the scan matches by spelling: an aliased import, require(), pg.native, Reflect.construct or a dynamic import all make a pool it does not see; and lib/ (which the entry points import) and .cjs/.cts files are not scanned', () => {
    const missed = [
      `import { Pool as P } from 'pg'; const db = new P({ connectionString: url });`,
      `const db = new (require('pg').Pool)({ connectionString: url });`,
      `import pg from 'pg'; const db = new pg.native!.Pool({ connectionString: url });`,
      `import pg from 'pg'; const db = Reflect.construct(pg.Pool, [{ connectionString: url }]);`,
      `const { default: m } = await import('pg'); const C = m.Client; const c = new C(url);`,
      `import * as db from 'pg'; const p = new db.Pool({});`,
    ];
    for (const s of missed) expect(made.test(s), s).toBe(false);
    // what the scan walks: web/server, web/app, web/proxy.ts, tools/worker, tools/ops; files ending .ts .tsx .mts .mjs .js
    expect(/\.(ts|tsx|mts|mjs|js)$/.test('x.cjs') || /\.(ts|tsx|mts|mjs|js)$/.test('x.cts')).toBe(false);
  });

  it('today, by a wider search, no module the entry points use makes a pool or client of its own (lib/, tools/worker, tools/ops, web/server, web/app; tools/studio exempt)', () => {
    const walk = (d: string, out: string[] = []) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p, out);
        else if (/\.(c|m)?(t|j)sx?$/.test(e.name)) out.push(p);
      }
      return out;
    };
    const wide = /\bnew\s+\(?\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)*(?:Pool|Client)\b|require\(\s*['"]pg['"]\s*\)|import\(\s*['"]pg['"]\s*\)|Reflect\.construct|\bimport\s*\{[^}]*\b(?:Pool|Client)\s+as\b|from\s+['"](?:postgres|pg-pool|@neondatabase\/serverless|kysely)['"]/;
    const files = ['lib', 'tools/worker', 'tools/ops', 'web/server', 'web/app'].flatMap((d) => walk(path.join(ROOT, d)));
    const hits = files.filter((f) => wide.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
    // lib/db is the pool itself
    expect(hits.filter((h) => h !== 'lib/db/service-pool.ts')).toEqual([]);
  });
});
