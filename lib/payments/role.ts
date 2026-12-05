// Every statement lib/payments runs goes through here: in a transaction, after `set local role` to the configured role
// (e.g. 'service_role'). Supabase's session pooler ignores a `-c role=` connection option
// (docs/research/supabase-first-apply-2026-12-05.md), so a server that logs in as another user switches here, and a
// login that may ONLY become service_role (Supabase's own API login) can run every function of this module.
import pg from 'pg';
import { atomically, type Db, type Tx } from '../credits/db';

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function checkRoleName(role: string | undefined): void {
  if (role !== undefined && !ROLE_NAME.test(role)) throw new Error('dbRole must be a plain role name');
}

/**
 * Runs fn in a transaction whose first statement is `set local role <role>` (no switch when role is unset). A pool:
 * BEGIN (read committed) ... COMMIT on one of its connections, NOT retried (fn may call Stripe). A client: inside the
 * caller's transaction under a savepoint, or a transaction of its own (lib/credits' atomically).
 */
export async function withRole<T>(db: Db, role: string | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  checkRoleName(role);
  const body = async (tx: Tx) => {
    if (role) await tx.query(`set local role ${role}`);
    return fn(tx);
  };
  if (db instanceof pg.Pool) {
    const client = await db.connect();
    try {
      await client.query('begin isolation level read committed');
      const r = await body(client);
      await client.query('commit');
      return r;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  return atomically(db, body);
}

/** The creator lock every payment write of a creator takes (the receiver's transactions and the plan page). */
export async function lockCreator(tx: Tx, creatorId: string): Promise<void> {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 7042))`, [`payments_creator:${creatorId}`]);
}
