// Chaos finding 1 (tests/chaos/findings.ts: db-restart, db-drop, db-unreachable): a database connection that fails
// must never end the process, idle or in use; a statement in flight fails to its caller; the next one reconnects; a
// program started while the database is down waits for it (lib/db's guardPool and waitForDatabase).
// The database is reached through a TCP proxy that cuts and refuses connections (tests/chaos/lib/dbproxy.ts, used here
// as it is), not by touching the shared Postgres.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guardPool, servicePool, waitForDatabase } from '../lib/db';
import { DbProxy } from './chaos/lib/dbproxy';

const URL0 = new URL(process.env.DATABASE_URL as string);
let proxy: DbProxy;
let url: string;
const uncaught: unknown[] = [];
const onUncaught = (e: unknown) => { uncaught.push(e); };

beforeAll(async () => {
  proxy = new DbProxy({ host: URL0.hostname, port: Number(URL0.port || 5432) });
  const port = await proxy.listen('t');
  const u = new URL(URL0.toString());
  u.port = String(port);
  url = u.toString();
  process.on('uncaughtException', onUncaught);
});

afterAll(async () => {
  process.off('uncaughtException', onUncaught);
  await proxy.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('lib/db: a database connection that fails never ends the process', () => {
  it('the cause: a plain pg Pool leaves a checked-out client with no "error" listener (pg-pool removes its own at checkout)', async () => {
    const raw = new pg.Pool({ connectionString: url, max: 1 });
    const c = await raw.connect();
    expect(c.listenerCount('error')).toBe(0);
    c.release();
    await raw.end();
    // guarded: the same client shape has a listener for its whole life
    const g = guardPool(new pg.Pool({ connectionString: url, max: 1 }), () => {});
    const c2 = await g.connect();
    expect(c2.listenerCount('error')).toBeGreaterThan(0);
    c2.release();
    await g.end();
  });

  it('a connection cut while a caller holds it (in a transaction): the statement fails to the caller, nothing is thrown at the process, the next statement reconnects', async () => {
    const seen: Error[] = [];
    const pool = servicePool(url, { max: 2, onConnectionError: (e) => seen.push(e) });
    const c = await pool.connect();
    await c.query('begin');
    const slow = c.query('select pg_sleep(5)').then(() => 'ok', (e: Error) => `failed: ${e.message}`);
    await sleep(200);
    expect(proxy.drop('t')).toBeGreaterThan(0);
    expect(await slow).toMatch(/^failed/);
    await sleep(100);
    c.release();
    expect(seen.length).toBeGreaterThan(0);
    expect(uncaught).toEqual([]);
    const r = await pool.query('select 1 as one');
    expect(r.rows[0].one).toBe(1);
    await pool.end();
  });

  it('an IDLE connection cut: nothing is thrown at the process; the next statement reconnects', async () => {
    const pool = servicePool(url, { max: 2, onConnectionError: () => {} });
    await Promise.all([pool.query('select 1'), pool.query('select 1')]);
    expect(pool.idleCount).toBeGreaterThan(0);
    proxy.drop('t');
    await sleep(300);
    expect(uncaught).toEqual([]);
    expect((await pool.query('select 2 as two')).rows[0].two).toBe(2);
    await pool.end();
  });

  it('a database restarted (every connection cut, refused for a while): statements fail during it, work again after it, with no person doing anything', async () => {
    const pool = servicePool(url, { max: 4, onConnectionError: () => {} });
    await pool.query('select 1');
    const restart = proxy.restart(1500, 't');
    await sleep(100);
    await expect(pool.query('select 1')).rejects.toBeTruthy();
    await restart;
    expect((await pool.query('select 3 as three')).rows[0].three).toBe(3);
    expect(uncaught).toEqual([]);
    await pool.end();
  });

  it('waitForDatabase: a program started while the database refuses connections waits, says so, and goes on when it answers', async () => {
    const pool = servicePool(url, { max: 1, onConnectionError: () => {} });
    proxy.set({ kind: 'refuse' }, 't');
    const events: { event: string; attempt: number }[] = [];
    let done = false;
    const w = waitForDatabase(pool, { firstDelayMs: 100, maxDelayMs: 300, log: (e) => events.push(e) }).then(() => { done = true; });
    await sleep(1200);
    expect(done).toBe(false);
    expect(events.filter((e) => e.event === 'db_waiting').length).toBeGreaterThanOrEqual(3);
    proxy.set(null, 't');
    await w;
    expect(events.at(-1)?.event).toBe('db_ready');
    expect(uncaught).toEqual([]);
    await pool.end();
  });

  it('waitForDatabase stops when the program stops (its signal)', async () => {
    const pool = servicePool(url, { max: 1, onConnectionError: () => {} });
    proxy.set({ kind: 'refuse' }, 't');
    const ac = new AbortController();
    const w = waitForDatabase(pool, { firstDelayMs: 100, signal: ac.signal });
    await sleep(250);
    ac.abort(new Error('stopping'));
    await expect(w).rejects.toThrow('stopping');
    proxy.set(null, 't');
    await pool.end();
  });
});
