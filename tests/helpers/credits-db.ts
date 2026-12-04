// Test helper for the credit balance's tests (lib/credits; tests/req-prod-57, 59, 60, 62, 64,
// req-mon-12, 13, 14, req-tech-77, credits-return).
//
// The database is tests/helpers/ledger-db.ts's: a throwaway database per test file, with the Supabase
// shim and every migration applied (the credits migration among them), dropped at the end. A creator
// is made with that helper's makeCreator, which also gives the creator channels (and, through the old
// migrations, two budget-cap records per channel at 0 credits: the old ledger's, unused by lib/credits).
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { makeCreator } from './ledger-db';

export { createLedgerTestDb, allAtOnce, seeded, type LedgerTestDb } from './ledger-db';

/**
 * The settings a test chooses. None has a decided value (docs/REQUIREMENTS.md REQ-PROD-60,
 * REQ-MON-12 to 14); these are test values only. With them a credit covers $0.0005 of provider cost
 * and sells for $0.001, so the difference is half of what a credit sells for.
 */
export const ENV: Record<string, string> = {
  CREDIT_COVERS_USD_MICROS: '500',
  CREDITS_PER_USD: '1000',
  PLAN_MONTHLY_CREDITS: '20000',
  FREE_TIER_CREDITS: '300',
  ROLLOVER_CAP_CREDITS: '5000',
};

export const env = (over: Record<string, string | undefined> = {}) => ({ ...ENV, ...over });

/** One whole credit, in millionths of a credit. */
export const CREDIT = 1_000_000;

export async function newCreator(db: pg.Pool | pg.Client, channels = 1): Promise<{ creatorId: string; userId: string; channelIds: string[] }> {
  return makeCreator(db, { channels });
}

export const project = () => randomUUID();
export const key = (prefix = 'k') => `${prefix}-${randomUUID()}`;

/** The balance as the entries add up to, computed here, independently of lib/credits. */
export async function sumOfEntries(db: pg.Pool | pg.Client, creatorId: string): Promise<number> {
  const { rows } = await db.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id = $1`, [creatorId]);
  return Number(rows[0].s);
}

export async function entryCount(db: pg.Pool | pg.Client, creatorId: string): Promise<number> {
  const { rows } = await db.query(`select count(*)::int as n from credit_entries where creator_id = $1`, [creatorId]);
  return rows[0].n;
}

/** ceil(costUsdMicros * 1e6 / covers), computed here with BigInt, independently of lib/credits. */
export function expectedMicroCredits(costUsdMicros: number, covers: number): number {
  const a = BigInt(costUsdMicros) * 1_000_000n;
  const b = BigInt(covers);
  return Number((a + b - 1n) / b);
}
