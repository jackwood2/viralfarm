// How lib/credits talks to Postgres. Uses lib/ledger/db.ts's Db and Tx types and its int() (a bigint
// from the database as a safe whole number); its own transaction helper, below, differs from
// lib/ledger's inTransaction in one way: a client that is not inside a transaction is given one of its
// own, instead of being refused, so a separate connection (a concurrency test, a script) can be passed.
import pg from 'pg';
import type { Db, Tx } from '../ledger/db';

export { int, type Db, type Tx } from '../ledger/db';

/**
 * Serialization failure (40001) and deadlock (40P01): the transaction did nothing and may simply be run again.
 * At REPEATABLE READ or SERIALIZABLE the credits migration's insert trigger raises 40001 for a writer whose
 * snapshot predates another entry of the same creator (C1, docs/verification/credits-gateway-2026-12-04.md).
 */
const RETRYABLE = new Set(['40001', '40P01']);
/** lib/credits' own transactions: READ COMMITTED whatever the session default (F4). */
export const RC: AtomicallyOptions = { isolation: 'read committed' };

/** Tries in all, when lib/credits owns the transaction. Every function here is idempotent by key, so a retry is safe. */
export const SERIALIZATION_TRIES = 8;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `isolation`: when set, the transaction this module opens runs at it whatever the session's default. */
export interface AtomicallyOptions {
  isolation?: 'read committed';
}

async function ownTransaction<T>(client: Tx, fn: (tx: Tx) => Promise<T>, o: AtomicallyOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await client.query(o.isolation ? `begin isolation level ${o.isolation}` : 'begin');
    try {
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      if (!RETRYABLE.has((e as { code?: string }).code ?? '') || attempt >= SERIALIZATION_TRIES) throw e;
      // A short, growing, jittered pause, so writers that collided do not collide again in step.
      await pause(Math.floor(Math.random() * 5 * attempt) + attempt);
    }
  }
}

/**
 * Runs fn atomically. A pool: BEGIN ... COMMIT on one of its connections. A client inside the caller's
 * transaction: under a savepoint, so a failure undoes only this call's work. A client outside any
 * transaction: BEGIN ... COMMIT on it. When the transaction is this function's own (a pool, a client outside
 * one), a serialization failure or deadlock is retried, up to SERIALIZATION_TRIES tries in all; inside a caller's
 * transaction it is thrown to the caller, whose snapshot cannot be renewed from here.
 *
 * `isolation` (lib/credits passes 'read committed' for every transaction of its own, F4 of
 * docs/verification/credits-gateway-2-2026-12-04.md): the transaction this function opens is begun at that level,
 * whatever the session's default_transaction_isolation. At READ COMMITTED the insert trigger's counter update waits
 * for the creator's lock and goes on, instead of failing with 40001 as it does at REPEATABLE READ or SERIALIZABLE.
 * Inside a caller's transaction the caller's level stands (it cannot be changed there).
 */
export async function atomically<T>(db: Db, fn: (tx: Tx) => Promise<T>, opts: AtomicallyOptions = {}): Promise<T> {
  if (db instanceof pg.Pool) {
    const client = await db.connect();
    try {
      return await ownTransaction(client, fn, opts);
    } finally {
      client.release();
    }
  }
  try {
    await db.query('savepoint credits_call');
  } catch (e) {
    // 25P01: SAVEPOINT outside a transaction block. Postgres refuses it and changes nothing.
    if ((e as { code?: string }).code === '25P01') return ownTransaction(db, fn, opts);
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
