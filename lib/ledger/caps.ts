// Cap records: changing a cap against the creator's allowance (REQ-TECH-29, REQ-MON-11,
// REQ-PROD-14), reading spend-vs-cap (REQ-TECH-28, REQ-PROD-32), and checking the stored totals.
import { loadLedgerConfig, type LedgerConfig } from './config';
import { inTransaction, int, periodOf, LedgerError, type Db } from './db';
import { assertWhole } from './money';
import type { CapKind } from './ledger';

export type SetCapResult =
  | { ok: true; capCredits: number; allowanceCredits: number; totalCredits: number }
  | { ok: false; message: string; allowanceCredits: number; totalCredits: number };

/**
 * Sets one of a channel's two caps (both exist from the channel's creation, at 0). One transaction
 * that locks the creator's row first, so two changes for one creator are checked one after the
 * other; refuses if the sum of all the creator's caps would exceed the allowance. Lowering a cap
 * below what is already spent or reserved is allowed: remaining just becomes zero.
 */
export async function setCap(
  db: Db,
  input: { channelId: string; kind: CapKind; credits: number },
  config: LedgerConfig = loadLedgerConfig(),
): Promise<SetCapResult> {
  assertWhole(input.credits, 'cap credits');
  return inTransaction(db, async (tx) => {
    const owner = await tx.query(
      `select cr.id, cr.has_active_plan from channels ch join creators cr on cr.id = ch.creator_id
        where ch.id = $1 for update of cr`,
      [input.channelId],
    );
    if (!owner.rows.length) throw new LedgerError(`no channel ${input.channelId}`, 'not_found');
    const { id: creatorId, has_active_plan: hasPlan } = owner.rows[0];

    const allowance = hasPlan ? config.planMonthlyCredits : config.freeTierCredits;
    if (allowance === undefined) {
      throw new LedgerError(`${hasPlan ? 'PLAN_MONTHLY_CREDITS' : 'FREE_TIER_CREDITS'} is not set, so no cap can be checked`, 'config');
    }

    const others = await tx.query(
      `select coalesce(sum(cap_credits), 0)::bigint as total from budget_caps
        where creator_id = $1 and not (channel_id = $2 and kind = $3)`,
      [creatorId, input.channelId, input.kind],
    );
    const totalCredits = int(others.rows[0].total) + input.credits;
    if (totalCredits > allowance) {
      const fmt = (n: number) => n.toLocaleString('en-US');
      return {
        ok: false,
        allowanceCredits: allowance,
        totalCredits,
        message:
          `This cap would bring your caps to ${fmt(totalCredits)} credits a month, over your allowance of ` +
          `${fmt(allowance)}. Lower this cap to ${fmt(Math.max(0, allowance - (totalCredits - input.credits)))} or less, ` +
          `or lower another channel's cap first.`,
      };
    }

    await tx.query(`update budget_caps set cap_credits = $3, updated_at = now() where channel_id = $1 and kind = $2`, [
      input.channelId,
      input.kind,
      input.credits,
    ]);
    return { ok: true, capCredits: input.credits, allowanceCredits: allowance, totalCredits };
  });
}

export interface CapSpend {
  capId: string;
  kind: CapKind;
  /** First day of the UTC month reported, 'YYYY-MM-DD'. */
  periodStart: string;
  capCredits: number;
  /** Sum of the period's ledger entries (spend minus releases). */
  spentCredits: number;
  /** Sum of the period's open reservations. */
  reservedCredits: number;
  /** cap - (spent + reserved), never below zero (a cap lowered below spend, REQ-PROD-14). */
  remainingCredits: number;
}

/**
 * REQ-TECH-28: spend-vs-cap for both of a channel's caps, read from the ledger entries and the open
 * reservations at the moment of asking (not from the stored counters). A single statement, so it
 * needs no transaction.
 */
export async function getSpendVsCap(
  db: Db,
  input: { channelId: string; at?: Date },
): Promise<Record<CapKind, CapSpend>> {
  const { rows } = await db.query(
    `with p as (select ${periodOf('$2')} as period_start)
     select c.id, c.kind, c.cap_credits, p.period_start::text as period_start,
            coalesce((select sum(e.credits) from ledger_entries e
                       where e.cap_id = c.id and e.period_start = p.period_start), 0)::bigint as spent,
            coalesce((select sum(r.credits) from reservations r
                       where r.cap_id = c.id and r.period_start = p.period_start and r.state = 'open'), 0)::bigint as reserved
       from budget_caps c cross join p
      where c.channel_id = $1`,
    [input.channelId, input.at ?? null],
  );
  if (rows.length !== 2) throw new LedgerError(`channel ${input.channelId} does not have its two caps`, 'not_found');
  const out = {} as Record<CapKind, CapSpend>;
  for (const r of rows) {
    const capCredits = int(r.cap_credits);
    const spentCredits = int(r.spent);
    const reservedCredits = int(r.reserved);
    out[r.kind as CapKind] = {
      capId: r.id, kind: r.kind, periodStart: r.period_start, capCredits, spentCredits, reservedCredits,
      remainingCredits: Math.max(0, capCredits - spentCredits - reservedCredits),
    };
  }
  return out;
}

export interface TotalsMismatch {
  capId: string;
  periodStart: string;
  storedSpent: number;
  entriesSum: number;
  storedReserved: number;
  openReservationsSum: number;
}

/** REQ-TECH-28: every cap period whose stored counters differ from the entries and open
 * reservations. Must always return an empty list. */
export async function checkStoredTotals(db: Db): Promise<TotalsMismatch[]> {
  const { rows } = await db.query(
    `select cap_id, period_start::text as period_start, spent_credits, entries_credits, reserved_credits, open_reserved_credits
       from cap_period_total_mismatches order by cap_id, period_start`,
  );
  return rows.map((r) => ({
    capId: r.cap_id, periodStart: r.period_start, storedSpent: int(r.spent_credits), entriesSum: int(r.entries_credits),
    storedReserved: int(r.reserved_credits), openReservationsSum: int(r.open_reserved_credits),
  }));
}
