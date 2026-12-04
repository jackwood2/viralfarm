// How lib/credits talks to Postgres. Uses lib/ledger/db.ts's Db and Tx types and its int() (a bigint
// from the database as a safe whole number); its own transaction helper, below, differs from
// lib/ledger's inTransaction in one way: a client that is not inside a transaction is given one of its
// own, instead of being refused, so a separate connection (a concurrency test, a script) can be passed.
import pg from 'pg';
import type { Db, Tx } from '../ledger/db';

export { int, type Db, type Tx } from '../ledger/db';

async function ownTransaction<T>(client: Tx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  await client.query('begin');
  try {
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  }
}

/**
 * Runs fn atomically. A pool: BEGIN ... COMMIT on one of its connections. A client inside the caller's
 * transaction: under a savepoint, so a failure undoes only this call's work. A client outside any
 * transaction: BEGIN ... COMMIT on it.
 */
export async function atomically<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (db instanceof pg.Pool) {
    const client = await db.connect();
    try {
      return await ownTransaction(client, fn);
    } finally {
      client.release();
    }
  }
  try {
    await db.query('savepoint credits_call');
  } catch (e) {
    // 25P01: SAVEPOINT outside a transaction block. Postgres refuses it and changes nothing.
    if ((e as { code?: string }).code === '25P01') return ownTransaction(db, fn);
    throw e;
  }
  try {
    const result = await fn(db);
    await db.query('release savepoint credits_call');
    return result;
  } catch (e) {
    await db.query('rollback to savepoint credits_call').catch(() => {});
    throw e;
  }
}
