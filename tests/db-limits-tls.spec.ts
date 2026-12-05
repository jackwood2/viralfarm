// docs/DECISIONS-REVIEW.md R-28 (REQ-TECH-93: nothing that fails takes the rest down): lib/db's pool had no time limits
// and did not check the pooler's TLS certificate. Now:
// - time limits as settings with stated defaults: DB_CONNECT_TIMEOUT_MS (connecting, and waiting for a free connection),
//   DB_STATEMENT_TIMEOUT_MS, DB_LOCK_TIMEOUT_MS, DB_IDLE_IN_TRANSACTION_TIMEOUT_MS, the last three applied with
//   `set local` in every transaction (a transaction pooler keeps nothing set for a session);
// - the server's certificate verified against the CA in DATABASE_CA_FILE (Supabase: "The certificate is available
//   through the dashboard under the SSL Configuration section"; verify-full "Recommended when SSL enforcement is
//   enabled": supabase.com/docs/guides/platform/ssl-enforcement, read 2026-12-05), host name included; a remote host
//   with no CA is refused unless DATABASE_TLS_INSECURE=1 says otherwise; a local host (the test database) uses no TLS.
// The TLS cases run against a local stand-in that answers Postgres' SSLRequest and then speaks TLS with a certificate
// made here by openssl (skipped if openssl is not installed).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { databaseTls, readDbLimits, servicePool } from '../lib/db';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';

let t: LedgerTestDb;
let dir: string;
beforeAll(async () => {
  t = await createLedgerTestDb('dblimits', { poolSize: 3 });
  await t.pool.query(`create table public.dblimits_locked (k int)`);
  await t.pool.query(`grant all on public.dblimits_locked to service_role`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-dblimits-'));
}, 60_000);
afterAll(async () => {
  await t?.pool.query(`drop table if exists public.dblimits_locked`).catch(() => {});
  await t?.drop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const pools: pg.Pool[] = [];
const pool = (env: Record<string, string>, url = t.url) => { const p = servicePool(url, { max: 2, env }); p.on('error', () => {}); pools.push(p); return p; };
afterAll(async () => { for (const p of pools) await p.end().catch(() => {}); });

describe('time limits', () => {
  it('the defaults, and each setting read and checked', () => {
    expect(readDbLimits({})).toEqual({ connectTimeoutMs: 5_000, statementTimeoutMs: 15_000, lockTimeoutMs: 10_000, idleInTransactionTimeoutMs: 60_000 });
    expect(readDbLimits({ DB_STATEMENT_TIMEOUT_MS: '250' }).statementTimeoutMs).toBe(250);
    expect(() => readDbLimits({ DB_LOCK_TIMEOUT_MS: '-1' })).toThrow(/DB_LOCK_TIMEOUT_MS/);
    expect(() => readDbLimits({ DB_CONNECT_TIMEOUT_MS: '0' })).toThrow(/DB_CONNECT_TIMEOUT_MS/);
  });

  it('a statement on its own and one in the caller\'s transaction are cancelled at DB_STATEMENT_TIMEOUT_MS', async () => {
    const p = pool({ DB_STATEMENT_TIMEOUT_MS: '200' });
    expect((await p.query(`show statement_timeout`)).rows[0].statement_timeout).toBe('200ms');
    const t0 = Date.now();
    await expect(p.query(`select pg_sleep(2)`)).rejects.toMatchObject({ code: '57014' });
    expect(Date.now() - t0).toBeLessThan(1_500);
    const c = await p.connect();
    try {
      await c.query('begin');
      expect((await c.query(`show statement_timeout`)).rows[0].statement_timeout).toBe('200ms');
      await expect(c.query(`select pg_sleep(2)`)).rejects.toMatchObject({ code: '57014' });
      await c.query('rollback');
    } finally { c.release(); }
    // A known slow piece of work may set its own longer limit inside its transaction.
    const d = await p.connect();
    try {
      await d.query('begin');
      await d.query(`set local statement_timeout = 2000`);
      await d.query(`select pg_sleep(0.4)`);
      await d.query('commit');
    } finally { d.release(); }
  });

  it('a lock held elsewhere is given up at DB_LOCK_TIMEOUT_MS', async () => {
    const p = pool({ DB_LOCK_TIMEOUT_MS: '200' });
    const holder = await t.pool.connect();
    try {
      await holder.query('begin');
      await holder.query(`lock table public.dblimits_locked in access exclusive mode`);
      const t0 = Date.now();
      await expect(p.query(`select count(*) from public.dblimits_locked`)).rejects.toMatchObject({ code: '55P03' });
      expect(Date.now() - t0).toBeLessThan(1_500);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('a transaction left idle longer than DB_IDLE_IN_TRANSACTION_TIMEOUT_MS is ended by the server, its locks freed', async () => {
    const p = pool({ DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '200' });
    const c = await p.connect();
    c.on('error', () => {});
    let failed: unknown = null;
    try {
      await c.query('begin');
      await c.query(`lock table public.dblimits_locked in access exclusive mode`);
      await new Promise((r) => setTimeout(r, 700));
      await c.query(`select 1`).catch((e) => { failed = e; });
    } finally { c.release(true); }
    expect(failed).not.toBeNull();
    // The lock went with the ended session.
    expect((await t.pool.query(`select count(*)::int as n from public.dblimits_locked`)).rows[0].n).toBe(0);
  });

  it('a server that accepts the connection and never answers is given up at DB_CONNECT_TIMEOUT_MS', async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    try {
      const port = (silent.address() as net.AddressInfo).port;
      const p = pool({ DB_CONNECT_TIMEOUT_MS: '300' }, `postgres://u:p@127.0.0.1:${port}/x`);
      const t0 = Date.now();
      await expect(p.query('select 1')).rejects.toThrow(/timeout/i);
      expect(Date.now() - t0).toBeLessThan(3_000);
    } finally {
      silent.close();
    }
  });
});

describe('TLS to a remote database', () => {
  it('a local host uses no TLS; a remote host needs DATABASE_CA_FILE, or DATABASE_TLS_INSECURE=1 said out loud', () => {
    expect(databaseTls('postgres://u:p@127.0.0.1:54329/x', {})).toBeUndefined();
    expect(databaseTls('postgres://u:p@localhost:54329/x', {})).toBeUndefined();
    expect(() => databaseTls('postgres://u:p@aws-0-eu-west-2.pooler.supabase.com:5432/postgres', {})).toThrow(/DATABASE_CA_FILE/);
    expect(databaseTls('postgres://u:p@db.example.com:5432/x', { DATABASE_TLS_INSECURE: '1' })).toEqual({ rejectUnauthorized: false });
    expect(() => databaseTls('postgres://u:p@db.example.com:5432/x', { DATABASE_CA_FILE: path.join(dir, 'missing.crt') })).toThrow(/DATABASE_CA_FILE/);
    const ca = path.join(dir, 'some.crt');
    fs.writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nnot really\n-----END CERTIFICATE-----\n');
    expect(databaseTls('postgres://u:p@db.example.com:5432/x', { DATABASE_CA_FILE: ca })).toMatchObject({ rejectUnauthorized: true, ca: expect.stringContaining('BEGIN CERTIFICATE') });
    expect(() => servicePool('postgres://u:p@db.example.com:5432/x', { env: {} })).toThrow(/DATABASE_CA_FILE/);
  });

  const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

  it.skipIf(!hasOpenssl)('the server\'s certificate is verified against the CA file, host included (verify-full)', async () => {
    const cert = (name: string, ip: string) => {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}`, '-addext', `subjectAltName=IP:${ip}`,
        '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.crt`)], { stdio: 'ignore' });
      return { key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.crt`)), file: path.join(dir, `${name}.crt`) };
    };
    const good = cert('good', '127.0.0.2');
    const other = cert('other', '127.0.0.2');
    const wrongHost = cert('wronghost', '127.0.0.3');
    let serving = good;
    let handshakes = 0;
    // Answers Postgres' SSLRequest with 'S', then speaks TLS; once the handshake is done it hangs up.
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write('S');
        const s = new tls.TLSSocket(sock, { isServer: true, key: serving.key, cert: serving.cert });
        s.on('error', () => {});
        s.on('secure', () => { handshakes += 1; s.destroy(); });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.2', r));
    const url = `postgres://u:p@127.0.0.2:${(server.address() as net.AddressInfo).port}/x`;
    try {
      const tryWith = async (env: Record<string, string>) => {
        const before = handshakes;
        const err = await pool({ DB_CONNECT_TIMEOUT_MS: '3000', ...env }, url).query('select 1').then(() => null, (e: Error) => e);
        return { err, handshook: handshakes > before };
      };
      // The right CA: the handshake completes (the stand-in then hangs up, so the query still fails).
      expect((await tryWith({ DATABASE_CA_FILE: good.file })).handshook).toBe(true);
      // Another CA: refused by our side.
      const wrong = await tryWith({ DATABASE_CA_FILE: other.file });
      expect(wrong.err?.message).toMatch(/self[- ]signed|unable to verify|certificate/i);
      // The right CA but a certificate for another host: refused (the host is checked, not only the chain).
      serving = wrongHost;
      const host = await tryWith({ DATABASE_CA_FILE: wrongHost.file });
      expect(host.err?.message).toMatch(/IP|altname|does not match|not in the cert/i);
      // Said out loud for local development: accepted unchecked.
      serving = good;
      expect((await tryWith({ DATABASE_TLS_INSECURE: '1' })).handshook).toBe(true);
    } finally {
      server.close();
    }
  }, 30_000);
});
