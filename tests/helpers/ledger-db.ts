// Test helper for the budget ledger's tests (tests/req-tech-15 … 30, req-prod-44, 45).
//
// Each test file gets its own fresh database, created from DATABASE_URL's server, with
// tests/sql/supabase-shim.sql and then every file in supabase/migrations/ applied in name order,
// and dropped at the end. So files never share rows or depend on the order they run in.
//
// Two options matter for what is being proved:
// - supabaseDefaults: also apply one of Supabase's two default-privilege set-ups before the
//   migrations (tests/sql/supabase-default-privileges-*.sql), as a real project would have them.
// - testClock (on unless set to false): creates the test-clock marker, the table
//   ledger_test_clock.enabled owned by the database's owner, in a schema the migrations never create.
//   It is the only thing that lets lib/ledger take an instant from its caller (reserve's `at`, the
//   sweep's `now`); see assertTestClock in lib/ledger/ledger.ts. A database built from the migrations
//   alone never has it, so there the ledger refuses a caller's clock.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { LedgerConfig } from '../../lib/ledger';
import { loadLedgerConfig } from '../../lib/ledger';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ADMIN_URL = process.env.DATABASE_URL as string;

/** Run as the test database's owner: switches lib/ledger's test clock on for that database only. */
export const TEST_CLOCK_MARKER_SQL = `
  create schema ledger_test_clock;
  create table ledger_test_clock.enabled (why text not null default 'created by tests/helpers/ledger-db.ts');
  revoke all on schema ledger_test_clock from public;
`;

export interface LedgerTestDb {
  url: string;
  pool: pg.Pool;
  /** A new, separate connection (for concurrency tests). The caller ends it. */
  connect(options?: { timezone?: string }): Promise<pg.Client>;
  drop(): Promise<void>;
}

function urlFor(database: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + database;
  return u.toString();
}

export function ledgerSql(): string[] {
  const dir = join(ROOT, 'supabase', 'migrations');
  const migrations = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'));
  return [readFileSync(join(ROOT, 'tests', 'sql', 'supabase-shim.sql'), 'utf8'), ...migrations];
}

/** label: a short name for the test file, e.g. 'tech15'. */
export async function createLedgerTestDb(
  label: string,
  options: { poolSize?: number; timezone?: string; supabaseDefaults?: 'legacy' | 'current'; testClock?: boolean } = {},
): Promise<LedgerTestDb> {
  const database = `vf_ledger_${label.replace(/[^a-z0-9]/gi, '').toLowerCase()}_${process.pid}_${Date.now() % 1_000_000}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`create database ${database}`);
  } finally {
    await admin.end();
  }

  const url = urlFor(database);
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  try {
    const [shim, ...migrations] = ledgerSql();
    await setup.query(shim);
    if (options.supabaseDefaults) {
      await setup.query(readFileSync(join(ROOT, 'tests', 'sql', `supabase-default-privileges-${options.supabaseDefaults}.sql`), 'utf8'));
    }
    for (const sql of migrations) await setup.query(sql);
    if (options.testClock !== false) await setup.query(TEST_CLOCK_MARKER_SQL);
  } finally {
    await setup.end();
  }

  const tzOption = (tz?: string) => (tz ? { options: `-c timezone=${tz}` } : {});
  const pool = new pg.Pool({ connectionString: url, max: options.poolSize ?? 25, ...tzOption(options.timezone) });
  // An idle pooled connection can still be closing on the server when drop() force-drops the
  // database, which terminates it (57P01). That is teardown, not a test result; without a listener
  // the pool would re-throw it as an unhandled error. Errors on checked-out clients still reach the test.
  pool.on('error', () => {});

  return {
    url,
    pool,
    async connect(o = {}) {
      const c = new pg.Client({ connectionString: url, ...tzOption(o.timezone ?? options.timezone) });
      // A test may kill this connection on purpose (a crashed worker); without a listener the
      // client's 'error' event would end the test process.
      c.on('error', () => {});
      await c.connect();
      return c;
    },
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      try {
        await a.query(`drop database if exists ${database} with (force)`);
      } finally {
        await a.end();
      }
    },
  };
}

/** The ledger's config with the allowances a test chooses (they have no decided value). */
export function ledgerTestConfig(over: Partial<LedgerConfig> = {}): LedgerConfig {
  return { ...loadLedgerConfig({}), planMonthlyCredits: 1_000_000, freeTierCredits: 1_000_000, ...over };
}

export interface CreatorFixture {
  creatorId: string;
  userId: string;
  channelIds: string[];
}

/**
 * A creator with `channels` channels. Caps are set straight in the table, bypassing the allowance
 * check: this is test setup, not the code under test.
 */
export async function makeCreator(
  db: pg.Pool | pg.Client,
  opts: { channels?: number; manualCap?: number; autopilotCap?: number; activePlan?: boolean } = {},
): Promise<CreatorFixture> {
  const userId = randomUUID();
  const { rows } = await db.query(
    `insert into creators (user_id, has_active_plan) values ($1, $2) returning id`,
    [userId, opts.activePlan ?? false],
  );
  const creatorId: string = rows[0].id;
  const channelIds: string[] = [];
  for (let i = 0; i < (opts.channels ?? 1); i++) {
    const r = await db.query(`insert into channels (creator_id) values ($1) returning id`, [creatorId]);
    channelIds.push(r.rows[0].id);
  }
  if (opts.manualCap !== undefined) {
    await db.query(`update budget_caps set cap_credits = $1 where creator_id = $2 and kind = 'manual'`, [
      opts.manualCap,
      creatorId,
    ]);
  }
  if (opts.autopilotCap !== undefined) {
    await db.query(`update budget_caps set cap_credits = $1 where creator_id = $2 and kind = 'autopilot'`, [
      opts.autopilotCap,
      creatorId,
    ]);
  }
  return { creatorId, userId, channelIds };
}

/** Credits in one call: cost in millionths of a dollar for exactly n credits at $0.01 each. */
export const usd = (credits: number) => credits * 10_000;

/** What the ledger implies for one cap and period, computed here independently of lib/ledger. */
export async function ledgerImplies(
  db: pg.Pool | pg.Client,
  channelId: string,
  kind: 'manual' | 'autopilot',
  periodStart: string,
): Promise<{ cap: number; spent: number; reserved: number; remaining: number }> {
  const { rows } = await db.query(
    `select c.cap_credits::int as cap,
            coalesce((select sum(credits) from ledger_entries e
                       where e.cap_id = c.id and e.period_start = $3::date), 0)::int as spent,
            coalesce((select sum(credits) from reservations r
                       where r.cap_id = c.id and r.period_start = $3::date and r.state = 'open'), 0)::int as reserved
       from budget_caps c where c.channel_id = $1 and c.kind = $2`,
    [channelId, kind, periodStart],
  );
  const { cap, spent, reserved } = rows[0];
  return { cap, spent, reserved, remaining: Math.max(0, cap - spent - reserved) };
}

/** The first day of the current UTC month, as the ledger stores a period. */
export function currentPeriod(at: Date = new Date()): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/** Runs `n` copies of fn at once, each released together by a shared start signal. */
export async function allAtOnce<T>(n: number, fn: (i: number, ready: Promise<void>) => Promise<T>): Promise<T[]> {
  let go!: () => void;
  const ready = new Promise<void>((r) => (go = r));
  const runs = Array.from({ length: n }, (_, i) => fn(i, ready));
  go();
  return Promise.all(runs);
}

/** A small seeded random generator, so a failing random sequence can be replayed. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
