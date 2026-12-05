// Which credits a balance holds: plan credits, what is left of each purchase, and a deficit (REQ-MON-14 as amended
// 2026-12-04, REQ-MON-13, REQ-PROD-62). Nothing of this is stored: it is derived here from the creator's entries, in
// order, so the table stays append-only and the balance stays one number, the sum of the entries.
//
// The rules, applied to the entries one by one:
//   arriving credits    a plan grant, a plan change's grant, a refund, the free allowance, a purchase, a voice return:
//                       fill the deficit first (REQ-PROD-62); the rest is plan credits (grant, plan change, refund),
//                       free credits (the free allowance, REQ-MON-15), a new purchase lot (purchase), or goes back where
//                       the voice charge it returns drew from (voice return: its purchase lots, if not expired, then
//                       the free credits it drew, then plan)
//   a charge            drawn from plan credits first, then from the free credits (REQ-MON-15, as proposed: after plan
//                       credits, before bought ones; they never expire), then from the oldest purchase not yet past its
//                       expiry time, then a deficit (DECISIONS-PENDING 82, 106)
//   rollover_expiry     takes plan credits (never free or bought ones), as they stand where it was written: the month's turn
//                       removes the plan credits above the cap AT THE MOMENT IT RUNS, nothing computed as of a past
//                       month's end (the owner's rule, 2026-12-04). Should it take more than the plan credits there
//                       (only a turn written by hand could), the rest is drawn like a charge
//   purchase_expiry     takes what is left of its purchase and closes it. A purchase past its expiry time but not yet
//                       expired by an entry is drawn on by nothing, so the expiry takes exactly what was left at the
//                       expiry time; spending in between draws on plan credits or becomes a deficit
//
// Invariant (checked): plan + free + sum of purchase lots - deficit = the sum of the entries.
import { int, type Tx } from './db';

export interface EntryRow {
  id: number;
  kind: string;
  microCredits: number;
  createdAt: Date;
  billingMonth: string | null;
  returnsEntryId: number | null;
  expiresEntryId: number | null;
  rolloverCap: number | null;
  /** For a purchase: created_at + BOUGHT_CREDITS_MONTHS. */
  expiresAt: Date | null;
}

export interface Lot {
  purchaseEntryId: number;
  boughtAt: Date;
  expiresAt: Date;
  /** Millionths of a credit bought. */
  bought: number;
  /** Millionths of a credit left (0 once expired by an entry). */
  remaining: number;
  /** A purchase_expiry entry has closed it. */
  expired: boolean;
}

export interface Buckets {
  plan: number;
  /** The free allowance's credits left (REQ-MON-15): never trimmed, never expired. */
  free: number;
  deficit: number;
  lots: Lot[];
}

const CHARGES = new Set(['model', 'screening', 'voice', 'renderer']);

/**
 * SQL for a purchase's expiry instant, given the alias of its row (`p`) and the parameter holding BOUGHT_CREDITS_MONTHS
 * (`$2`): created_at plus the months recorded on the purchase (the setting, for a purchase that recorded none: one
 * written around the insert trigger) ON THE UTC CALENDAR, whatever the session's TimeZone (timestamptz plus months is
 * computed on the session's calendar; RISK of docs/verification/credits-gateway-3-2026-12-04.md). One definition: the
 * migration's function credits_read.purchase_expires_at, which the insert trigger and the credit_balances view call too.
 */
export const purchaseExpiresAtSql = (row: string, monthsParam: string) =>
  `credits_read.purchase_expires_at(${row}.created_at, coalesce(${row}.expires_after_months, ${monthsParam}::int))`;

/** The creator's entries, oldest first by id, with each purchase's expiry time. */
export async function loadEntries(tx: Tx, creatorId: string, boughtMonths: number): Promise<EntryRow[]> {
  const { rows } = await tx.query(
    `select e.id, e.kind, e.micro_credits, e.created_at, e.billing_month, e.returns_entry_id, e.expires_entry_id, e.rollover_cap_micro_credits,
            case when e.kind = 'purchase' then ${purchaseExpiresAtSql('e', '$2')} end as expires_at
       from credit_entries e where e.creator_id = $1 order by e.id`,
    [creatorId, boughtMonths],
  );
  return rows.map((r) => ({
    id: int(r.id),
    kind: r.kind as string,
    microCredits: int(r.micro_credits),
    createdAt: r.created_at as Date,
    billingMonth: (r.billing_month as string | null) ?? null,
    returnsEntryId: r.returns_entry_id == null ? null : int(r.returns_entry_id),
    expiresEntryId: r.expires_entry_id == null ? null : int(r.expires_entry_id),
    rolloverCap: r.rollover_cap_micro_credits == null ? null : int(r.rollover_cap_micro_credits),
    expiresAt: (r.expires_at as Date | null) ?? null,
  }));
}

/** Applies the entries in order (see the top of this file). */
export function derive(rows: EntryRow[]): Buckets {
  let plan = 0;
  let free = 0;
  let deficit = 0;
  const lots: Lot[] = [];
  const lotById = new Map<number, Lot>();
  const draws = new Map<number, { lot: Lot; amount: number }[]>();
  const freeDraws = new Map<number, number>();

  const fill = (x: number): number => {
    const f = Math.min(deficit, x);
    deficit -= f;
    return x - f;
  };
  /** Draws x from lots not past their expiry time at `at`, oldest first, then the deficit. */
  const fromLots = (x: number, at: Date, record?: { lot: Lot; amount: number }[]): void => {
    for (const lot of lots) {
      if (x === 0) break;
      if (lot.expired || lot.remaining === 0 || lot.expiresAt.getTime() <= at.getTime()) continue;
      const t = Math.min(lot.remaining, x);
      lot.remaining -= t;
      x -= t;
      record?.push({ lot, amount: t });
    }
    deficit += x;
  };
  /** A charge: plan credits, then free credits, then lots. Returns what was drawn from the free credits. */
  const draw = (x: number, at: Date, record?: { lot: Lot; amount: number }[]): number => {
    const t = Math.min(plan, x);
    plan -= t;
    const f = Math.min(free, x - t);
    free -= f;
    fromLots(x - t - f, at, record);
    return f;
  };

  for (const r of rows) {
    const a = r.microCredits;
    switch (r.kind) {
      case 'plan_grant':
      case 'plan_change':
      case 'refund':
        plan += fill(a);
        break;
      case 'free_allowance':
        free += fill(a);
        break;
      case 'purchase': {
        const lot: Lot = { purchaseEntryId: r.id, boughtAt: r.createdAt, expiresAt: r.expiresAt as Date, bought: a, remaining: fill(a), expired: false };
        lots.push(lot);
        lotById.set(r.id, lot);
        break;
      }
      case 'voice_return': {
        let rest = fill(a);
        for (const d of draws.get(r.returnsEntryId ?? -1) ?? []) {
          if (rest === 0) break;
          if (d.lot.expired || d.lot.expiresAt.getTime() <= r.createdAt.getTime()) continue;
          const t = Math.min(d.amount, rest);
          d.lot.remaining += t;
          rest -= t;
        }
        const backToFree = Math.min(freeDraws.get(r.returnsEntryId ?? -1) ?? 0, rest);
        free += backToFree;
        plan += rest - backToFree;
        break;
      }
      case 'rollover_expiry': {
        const x = -a;
        const t = Math.min(plan, x);
        plan -= t;
        fromLots(x - t, r.createdAt);
        break;
      }
      case 'purchase_expiry': {
        const lot = lotById.get(r.expiresEntryId ?? -1);
        const x = -a;
        if (!lot) { deficit += x; break; }
        const t = Math.min(lot.remaining, x);
        lot.remaining -= t;
        deficit += x - t;
        lot.expired = true;
        break;
      }
      default:
        if (CHARGES.has(r.kind)) {
          const record: { lot: Lot; amount: number }[] = [];
          const f = draw(-a, r.createdAt, record);
          if (r.kind === 'voice') { draws.set(r.id, record); freeDraws.set(r.id, f); }
        } else {
          throw new Error(`credits: an entry of unknown kind ${r.kind}`);
        }
    }
  }
  const sum = rows.reduce((t, r) => t + r.microCredits, 0);
  const parts = plan + free + lots.reduce((t, l) => t + l.remaining, 0) - deficit;
  if (sum !== parts) throw new Error(`credits: the derived buckets (${parts}) do not add up to the balance (${sum})`);
  return { plan, free, deficit, lots };
}

/**
 * C3-2: what is left of purchases past their expiry instant at `at` and not yet expired by an entry. Nothing draws on
 * such a lot after its expiry instant (above), so this is exactly what its purchase_expiry entry will take: the balance
 * a check uses is the sum of the entries less this, at once, and the entry written later changes nothing.
 */
export function dueUnexpired(b: Buckets, at: Date): number {
  return b.lots.reduce((t, l) => t + (!l.expired && l.expiresAt.getTime() <= at.getTime() ? l.remaining : 0), 0);
}
