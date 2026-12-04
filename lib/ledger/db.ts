// How the ledger talks to Postgres. Every function takes a `Db`: either a pool (the ledger opens and
// commits its own transaction) or a client that is already inside the caller's transaction (the
// jobs code finishes a stage and settles its reservation in one transaction, REQ-TECH-47).
import pg from 'pg';

export type Db = pg.Pool | pg.PoolClient | pg.Client;
export type Tx = pg.PoolClient | pg.Client;

export class LedgerError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'key_reused' | 'no_transaction' | 'config' | 'invalid',
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

/**
 * Runs fn atomically. With a pool: BEGIN ... COMMIT on one connection. With a client: inside the
 * caller's transaction, under a savepoint, so a failure here undoes only this call's work and leaves
 * the caller's transaction usable. Postgres refuses SAVEPOINT outside a transaction block, which is
 * how a client passed in without a transaction is caught instead of being run as several separate,
 * non-atomic statements.
 */
export async function inTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (db instanceof pg.Pool) {
    const client = await db.connect();
    try {
      await client.query('begin');
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  try {
    await db.query('savepoint ledger_call');
  } catch (e) {
    if ((e as { code?: string }).code === '25P01') {
      throw new LedgerError('pass a pool, or a client inside an open transaction (BEGIN first)', 'no_transaction');
    }
    throw e;
  }
  try {
    const result = await fn(db);
    await db.query('release savepoint ledger_call');
    return result;
  } catch (e) {
    await db.query('rollback to savepoint ledger_call').catch(() => {});
    throw e;
  }
}

/** Postgres bigint arrives as a string; turn it into a number, refusing anything not a safe integer. */
export function int(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`expected a whole number from the database, got ${String(v)}`);
  return n;
}

/** The SQL for "the first day of the UTC month containing <instant>", as a date. Never the session's
 * TimeZone: see docs/research/ledger-patterns.md, section 6. `$n` is a timestamptz or null (now). */
export const periodOf = (param: string) => `date_trunc('month', coalesce(${param}::timestamptz, now()) at time zone 'UTC')::date`;
