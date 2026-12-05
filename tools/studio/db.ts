// The studio's own database: created on the server named by STUDIO_DATABASE_URL and migrated (the Supabase shim, then
// every file of supabase/migrations/, as the tests do) the first time; afterwards used as it is. And the one fixed test
// customer.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { balance, purchaseCredits } from '../../lib/credits';
import { ledgerSql } from '../../tests/helpers/ledger-db';

/** The test customer's sign-in id: fixed, so every start finds the same customer. */
export const STUDIO_USER_ID = '5717d10e-0000-4000-8000-000000000001';
/**
 * The REAL run's test customer: another customer than the dry run's, so work a dry session left queued (or running) is
 * never claimed by a real session's worker (it claims only its own customer's projects): S2 of
 * docs/verification/projects-runner-render-2026-12-04.md, kept apart by construction.
 */
export const STUDIO_REAL_USER_ID = '5717d10e-0000-4000-8000-000000000002';

/** The sign-in id of the mode's test customer. */
export const studioUserId = (dry: boolean): string => (dry ? STUDIO_USER_ID : STUDIO_REAL_USER_ID);

export async function ensureDatabase(url: string, log: (e: Record<string, unknown>) => void): Promise<void> {
  const target = new URL(url);
  const name = target.pathname.slice(1);
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const a = new pg.Client({ connectionString: admin.toString() });
  a.on('error', () => {}); // a connection that fails mid-use fails its statement; it never ends the process
  await a.connect();
  let created = false;
  try {
    const { rows } = await a.query(`select 1 from pg_database where datname = $1`, [name]);
    if (!rows.length) {
      await a.query(`create database ${name}`); // the name is checked by config.ts (lower-case letters, digits, _)
      created = true;
    }
  } finally {
    await a.end();
  }
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {}); // as above
  await c.connect();
  try {
    if (created) {
      log({ event: 'studio.db_created', database: name });
      for (const sql of ledgerSql()) await c.query(sql);
      await c.query(`create schema studio; create table studio.setup (done_at timestamptz not null default now()); insert into studio.setup default values;`);
      log({ event: 'studio.db_migrated', database: name });
    } else {
      const { rows } = await c.query(`select to_regclass('studio.setup') is not null as ok`);
      if (!rows[0].ok) throw new Error(`the database ${name} exists but was not set up by the studio (or its setup was cut short): drop it, or name another in STUDIO_DATABASE_URL`);
    }
  } finally {
    await c.end();
  }
}

/** The test customer, made on first start with `initialMicroCredits` bought (a purchase: the balance is a plain sum). */
export async function ensureCustomer(pool: pg.Pool, o: { userId: string; initialMicroCredits: number; env: Record<string, string> }): Promise<{ creatorId: string; created: boolean }> {
  const found = (await pool.query(`select id from public.creators where user_id = $1`, [o.userId])).rows[0];
  if (found) return { creatorId: found.id, created: false };
  const { rows } = await pool.query(`insert into public.creators (user_id, has_active_plan) values ($1, true) returning id`, [o.userId]);
  const creatorId: string = rows[0].id;
  if (o.initialMicroCredits > 0) {
    const r = await purchaseCredits(pool, { creatorId, microCredits: o.initialMicroCredits, hasPaidPlan: true, verified: true, idempotencyKey: `studio-start:${creatorId}` }, { env: o.env });
    if (!r.ok) throw new Error(`the first credits could not be given: ${r.reason}`);
  }
  return { creatorId, created: true };
}

/** Adds credits to the test customer (a purchase, as the payment side would record one). */
export async function addCredits(pool: pg.Pool, o: { creatorId: string; microCredits: number; env: Record<string, string> }): Promise<number> {
  const r = await purchaseCredits(pool, { creatorId: o.creatorId, microCredits: o.microCredits, hasPaidPlan: true, verified: true, idempotencyKey: `studio-add:${randomUUID()}` }, { env: o.env });
  if (!r.ok) throw new Error(`credits not added: ${r.reason}`);
  return balance(pool, o.creatorId, { env: o.env });
}
