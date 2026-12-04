// The credit balance: one per creator, the sum of an append-only table of entries
// (supabase/migrations/20261204060000_credits.sql). See README.md in this folder for what each function
// guarantees. Every amount is a whole number: millionths of a credit, or millionths of a dollar.
import { atomically, int, type Db, type Tx } from './db';
import { readSetting, type Env } from './config';
import { CreditsError } from './errors';
import { creditsForCost, microCreditsOf } from './money';

/** The closed list of entry kinds (the migration's CHECK holds the same list). */
export type EntryKind =
  | 'model'
  | 'screening'
  | 'voice'
  | 'renderer'
  | 'voice_return'
  | 'refund'
  | 'plan_grant'
  | 'purchase'
  | 'rollover_expiry';

/** Charged after the fact, when the provider's reply has been read (REQ-PROD-61). */
export type AfterKind = 'model' | 'screening';
/** Charged before the step starts, at a price known first (REQ-PROD-61). */
export type UpfrontKind = 'voice' | 'renderer';

export interface CreditEntry {
  id: number;
  creatorId: string;
  projectId: string | null;
  kind: EntryKind;
  /** Signed: negative takes from the balance, positive adds to it. */
  microCredits: number;
  providerCostUsdMicros: number | null;
  creditCoversUsdMicros: number | null;
  creditsPerUsd: number | null;
  idempotencyKey: string;
  billingMonth: string | null;
  returnsEntryId: number | null;
  refundBy: string | null;
  refundReason: string | null;
  createdAt: Date;
}

export interface Written {
  entry: CreditEntry;
  /** True when the idempotency key had already been used for this same entry: nothing was written. */
  duplicate: boolean;
}

export interface Options {
  /** Where settings are read from; process.env by default. */
  env?: Env;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** -n without a negative zero (0 - 0 is +0; -0 would fail Object.is(0) comparisons downstream). */
const negate = (n: number) => 0 - n;

const nullableInt = (v: unknown) => (v === null || v === undefined ? null : int(v));

function toEntry(r: Record<string, unknown>): CreditEntry {
  return {
    id: int(r.id),
    creatorId: r.creator_id as string,
    projectId: (r.project_id as string | null) ?? null,
    kind: r.kind as EntryKind,
    microCredits: int(r.micro_credits),
    providerCostUsdMicros: nullableInt(r.provider_cost_usd_micros),
    creditCoversUsdMicros: nullableInt(r.credit_covers_usd_micros),
    creditsPerUsd: nullableInt(r.credits_per_usd),
    idempotencyKey: r.idempotency_key as string,
    billingMonth: (r.billing_month as string | null) ?? null,
    returnsEntryId: nullableInt(r.returns_entry_id),
    refundBy: (r.refund_by as string | null) ?? null,
    refundReason: (r.refund_reason as string | null) ?? null,
    createdAt: r.created_at as Date,
  };
}

// ----------------------------------------------------------------------------------------------
// Validation
// ----------------------------------------------------------------------------------------------
function uuid(v: unknown, what: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new CreditsError(`${what} must be a uuid; got ${String(v)}`, 'invalid');
  return v;
}
function idemKey(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > 200) throw new CreditsError('idempotencyKey must be a non-empty string of at most 200 characters', 'invalid');
  return v;
}
function wholeAtLeast(v: unknown, min: number, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new CreditsError(`${what} must be a whole number of at least ${min}; got ${String(v)}`, 'invalid');
  return v;
}
function month(v: unknown): string {
  if (typeof v !== 'string' || !MONTH.test(v)) throw new CreditsError(`billingMonth must be YYYY-MM; got ${String(v)}`, 'invalid');
  return v;
}

// ----------------------------------------------------------------------------------------------
// Writing an entry once
// ----------------------------------------------------------------------------------------------
type NewEntry = {
  creatorId: string;
  projectId: string | null;
  kind: EntryKind;
  microCredits: number;
  providerCostUsdMicros?: number | null;
  creditCoversUsdMicros?: number | null;
  creditsPerUsd?: number | null;
  idempotencyKey: string;
  billingMonth?: string | null;
  returnsEntryId?: number | null;
  refundBy?: string | null;
  refundReason?: string | null;
};

const COLUMNS =
  'creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, billing_month, returns_entry_id, refund_by, refund_reason';

function values(e: NewEntry): unknown[] {
  return [
    e.creatorId,
    e.projectId,
    e.kind,
    e.microCredits,
    e.providerCostUsdMicros ?? null,
    e.creditCoversUsdMicros ?? null,
    e.creditsPerUsd ?? null,
    e.idempotencyKey,
    e.billingMonth ?? null,
    e.returnsEntryId ?? null,
    e.refundBy ?? null,
    e.refundReason ?? null,
  ];
}

async function byKey(tx: Tx, key: string): Promise<CreditEntry | null> {
  const { rows } = await tx.query(`select * from credit_entries where idempotency_key = $1`, [key]);
  return rows.length ? toEntry(rows[0]) : null;
}

/**
 * The entry already written under this key, if any. It must be the same entry (same creator, kind and
 * project, and whatever `same` adds); a key reused for something else is refused.
 */
function sameOrRefuse(existing: CreditEntry, e: NewEntry, same: (x: CreditEntry) => boolean): Written {
  if (existing.creatorId !== e.creatorId || existing.kind !== e.kind || existing.projectId !== e.projectId || !same(existing)) {
    throw new CreditsError(`idempotency key ${e.idempotencyKey} was already used for a different entry (${existing.id})`, 'key_reused');
  }
  return { entry: existing, duplicate: true };
}

/** Inserts the entry unless its key exists; on a key that exists, returns that entry (see sameOrRefuse). */
async function insertOnce(tx: Tx, e: NewEntry, same: (x: CreditEntry) => boolean): Promise<Written> {
  try {
    const ins = await tx.query(
      `insert into credit_entries (${COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (idempotency_key) do nothing returning *`,
      values(e),
    );
    if (ins.rows.length) return { entry: toEntry(ins.rows[0]), duplicate: false };
  } catch (err) {
    if ((err as { code?: string }).code === '23503') throw new CreditsError(`no creator ${e.creatorId}`, 'not_found');
    throw err;
  }
  const existing = await byKey(tx, e.idempotencyKey);
  if (!existing) throw new Error(`credit entry key ${e.idempotencyKey} conflicted but no entry has it`);
  return sameOrRefuse(existing, e, same);
}

/** Takes the creator's lock row (creating it the first time), as the insert trigger does. */
async function lockCreator(tx: Tx, creatorId: string): Promise<void> {
  try {
    await tx.query(`insert into credit_accounts (creator_id) values ($1) on conflict do nothing`, [creatorId]);
  } catch (err) {
    if ((err as { code?: string }).code === '23503') throw new CreditsError(`no creator ${creatorId}`, 'not_found');
    throw err;
  }
  await tx.query(`select 1 from credit_accounts where creator_id = $1 for update`, [creatorId]);
}

// ----------------------------------------------------------------------------------------------
// Reading the balance
// ----------------------------------------------------------------------------------------------

/** REQ-PROD-57: the creator's balance, in millionths of a credit: the sum of their entries. */
export async function balance(db: Db, creatorId: string): Promise<number> {
  uuid(creatorId, 'creatorId');
  const { rows } = await db.query(`select coalesce(sum(micro_credits), 0)::bigint as b from credit_entries where creator_id = $1`, [creatorId]);
  return int(rows[0].b);
}

/** REQ-PROD-62: may a model call be sent for this creator? Only while the balance is above zero. */
export async function canSpend(db: Db, creatorId: string): Promise<boolean> {
  return (await balance(db, creatorId)) > 0;
}

// ----------------------------------------------------------------------------------------------
// Charges
// ----------------------------------------------------------------------------------------------
export interface ChargeInput {
  creatorId: string;
  projectId: string;
  kind: AfterKind;
  /** What the provider was paid, in millionths of a dollar. */
  providerCostUsdMicros: number;
  idempotencyKey: string;
}

export interface UpfrontInput {
  creatorId: string;
  projectId: string;
  kind: UpfrontKind;
  /** The step's price, known before it starts, in millionths of a dollar. */
  providerCostUsdMicros: number;
  idempotencyKey: string;
}

function chargeEntry(input: ChargeInput | UpfrontInput, kinds: readonly string[], env: Env): NewEntry {
  if (!kinds.includes(input.kind as string)) {
    throw new CreditsError(`kind must be one of ${kinds.join(', ')}; got ${String(input.kind)}`, 'invalid');
  }
  const creatorId = uuid(input.creatorId, 'creatorId');
  const projectId = uuid(input.projectId, 'projectId (every charge names its project, REQ-TECH-77)');
  const cost = wholeAtLeast(input.providerCostUsdMicros, 0, 'providerCostUsdMicros');
  const key = idemKey(input.idempotencyKey);
  // Both settings are read before anything is written, so a missing one writes nothing.
  const covers = readSetting('CREDIT_COVERS_USD_MICROS', env);
  const perUsd = readSetting('CREDITS_PER_USD', env);
  return {
    creatorId,
    projectId,
    kind: input.kind,
    microCredits: negate(creditsForCost(cost, covers)),
    providerCostUsdMicros: cost,
    creditCoversUsdMicros: covers,
    creditsPerUsd: perUsd,
    idempotencyKey: key,
  };
}

const sameCost = (e: NewEntry) => (x: CreditEntry) => x.providerCostUsdMicros === e.providerCostUsdMicros;

/**
 * REQ-PROD-60, 61, 62: deducts a model call's or a screening call's cost, already incurred. Never
 * refused for lack of balance: the call has been made and paid for, so it is recorded even when it takes
 * the balance below zero. The same idempotency key deducts once; the replay returns the first entry.
 */
export async function charge(db: Db, input: ChargeInput, opts: Options = {}): Promise<Written> {
  const e = chargeEntry(input, ['model', 'screening'], opts.env ?? process.env);
  return atomically(db, (tx) => insertOnce(tx, e, sameCost(e)));
}

export type UpfrontResult =
  | ({ ok: true } & Written)
  | { ok: false; balanceMicroCredits: number; priceMicroCredits: number; shortfallMicroCredits: number };

/**
 * REQ-PROD-61, 62: deducts the price of a voice call or a renderer block before it starts, or refuses,
 * writing nothing, when the balance does not cover it. Atomic: under the creator's lock, and checked
 * again by the database's insert trigger, so two upfront charges that together exceed the balance
 * cannot both pass. A key already charged returns its entry, whatever the balance is now.
 */
export async function chargeUpfront(db: Db, input: UpfrontInput, opts: Options = {}): Promise<UpfrontResult> {
  const e = chargeEntry(input, ['voice', 'renderer'], opts.env ?? process.env);
  const price = negate(e.microCredits);
  try {
    return await atomically(db, async (tx): Promise<UpfrontResult> => {
      // Lock only if the creator has a lock row: a creator without one has no entries, a balance of zero,
      // and a refusal must change nothing. The insert's trigger takes the lock in any case.
      await tx.query(`select 1 from credit_accounts where creator_id = $1 for update`, [e.creatorId]);
      const existing = await byKey(tx, e.idempotencyKey);
      if (existing) return { ok: true, ...sameOrRefuse(existing, e, sameCost(e)) };
      const bal = await balance(tx, e.creatorId);
      if (bal < price) return refusal(bal, price);
      return { ok: true, ...(await insertOnce(tx, e, sameCost(e))) };
    });
  } catch (err) {
    // The trigger's own check refused it (the balance moved between this call's read and its insert,
    // which the lock prevents unless the lock row was created meanwhile). Nothing was written.
    if ((err as { detail?: string }).detail === 'balance_does_not_cover') return refusal(await balance(db, e.creatorId), price);
    throw err;
  }
}

function refusal(bal: number, price: number): UpfrontResult {
  return { ok: false, balanceMicroCredits: bal, priceMicroCredits: price, shortfallMicroCredits: price - bal };
}

/**
 * REQ-PROD-61: gives back a voice charge after every try of the voice tool failed. One return per
 * charge, linked to it (returns_entry_id), mirroring it exactly: the same project and rates, the
 * opposite credits and provider cost. Asked again, it returns the first return.
 */
export async function returnCharge(db: Db, input: { entryId: number }): Promise<Written> {
  const id = wholeAtLeast(input.entryId, 1, 'entryId');
  return atomically(db, async (tx) => {
    const { rows } = await tx.query(`select * from credit_entries where id = $1`, [id]);
    if (!rows.length) throw new CreditsError(`no credit entry ${id}`, 'not_found');
    const orig = toEntry(rows[0]);
    if (orig.kind !== 'voice') throw new CreditsError(`only a voice charge can be returned; entry ${id} is ${orig.kind}`, 'invalid');
    const e: NewEntry = {
      creatorId: orig.creatorId,
      projectId: orig.projectId,
      kind: 'voice_return',
      microCredits: negate(orig.microCredits),
      providerCostUsdMicros: negate(orig.providerCostUsdMicros as number),
      creditCoversUsdMicros: orig.creditCoversUsdMicros,
      creditsPerUsd: orig.creditsPerUsd,
      idempotencyKey: `voice_return:${orig.id}`,
      returnsEntryId: orig.id,
    };
    return insertOnce(tx, e, (x) => x.returnsEntryId === orig.id);
  });
}

// ----------------------------------------------------------------------------------------------
// Credits added: the monthly grant, purchases, refunds. A deficit is filled first simply because the
// balance is a sum.
// ----------------------------------------------------------------------------------------------

/**
 * REQ-MON-12: the billing month's credits: PLAN_MONTHLY_CREDITS with a paid plan, FREE_TIER_CREDITS
 * without. One grant per creator and month: a second call for the month (with either plan) returns the
 * first grant and adds nothing.
 */
export async function grantPlanCredits(
  db: Db,
  input: { creatorId: string; billingMonth: string; hasPaidPlan: boolean },
  opts: Options = {},
): Promise<Written> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const m = month(input.billingMonth);
  const setting = input.hasPaidPlan ? 'PLAN_MONTHLY_CREDITS' : 'FREE_TIER_CREDITS';
  const amount = microCreditsOf(readSetting(setting, opts.env ?? process.env), setting);
  const e: NewEntry = { creatorId, projectId: null, kind: 'plan_grant', microCredits: amount, billingMonth: m, idempotencyKey: `plan_grant:${creatorId}:${m}` };
  return atomically(db, (tx) => insertOnce(tx, e, () => true));
}

export type PurchaseResult = ({ ok: true } & Written) | { ok: false; reason: 'no_paid_plan' };

/**
 * REQ-MON-13: extra credits bought by a creator on a paid plan. The caller has verified the payment
 * (verified: true) and says whether the creator has a paid plan; without one the purchase is refused
 * and nothing is written. The key (the payment's id) makes a purchase delivered twice count once.
 */
export async function purchaseCredits(
  db: Db,
  input: { creatorId: string; microCredits: number; hasPaidPlan: boolean; verified: true; idempotencyKey: string },
): Promise<PurchaseResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  if (input.verified !== true) throw new CreditsError('a purchase is recorded only once the caller has verified the payment', 'invalid');
  const amount = wholeAtLeast(input.microCredits, 1, 'microCredits');
  const key = idemKey(input.idempotencyKey);
  if (!input.hasPaidPlan) return { ok: false, reason: 'no_paid_plan' };
  const e: NewEntry = { creatorId, projectId: null, kind: 'purchase', microCredits: amount, idempotencyKey: key };
  return { ok: true, ...(await atomically(db, (tx) => insertOnce(tx, e, (x) => x.microCredits === amount))) };
}

/** REQ-PROD-64: credits given back by the team, recording who gave them and why. */
export async function refund(
  db: Db,
  input: { creatorId: string; projectId?: string | null; microCredits: number; givenBy: string; reason: string; idempotencyKey: string },
): Promise<Written> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const projectId = input.projectId == null ? null : uuid(input.projectId, 'projectId');
  const amount = wholeAtLeast(input.microCredits, 1, 'microCredits');
  const givenBy = typeof input.givenBy === 'string' ? input.givenBy.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!givenBy || givenBy.length > 200) throw new CreditsError('a refund records who gave it (givenBy, at most 200 characters)', 'invalid');
  if (!reason || reason.length > 2000) throw new CreditsError('a refund records why (reason, at most 2,000 characters)', 'invalid');
  const e: NewEntry = { creatorId, projectId, kind: 'refund', microCredits: amount, refundBy: givenBy, refundReason: reason, idempotencyKey: idemKey(input.idempotencyKey) };
  return atomically(db, (tx) => insertOnce(tx, e, (x) => x.microCredits === amount));
}

// ----------------------------------------------------------------------------------------------
// The month's turn
// ----------------------------------------------------------------------------------------------
export interface RolloverResult extends Written {
  /** Millionths of a credit that did not carry over (0 or more). */
  expiredMicroCredits: number;
}

/**
 * REQ-MON-14, at the end of `billingMonth`: a creator on a paid plan keeps their balance up to
 * ROLLOVER_CAP_CREDITS and the rest expires; a creator without one keeps none. The expiry is an entry (of
 * zero when nothing expires, which marks the month as turned). A negative balance is left as it is: a
 * deficit is not carried away. One per creator and month.
 *
 * Safe to run late. The balance the cap applies to is the balance at the month's end, which is taken to be
 * the moment the first grant of a LATER month was written: the sum of the creator's entries written before
 * that grant (by entry id). With no later grant yet, it is the balance now. So a turn run after the next
 * month's grant expires what it would have expired on time and never expires the new grant; credits spent
 * since then are not counted against the cap, and if they were the expired credits the balance may go
 * below zero (a deficit the next credits fill).
 */
export async function rollover(
  db: Db,
  input: { creatorId: string; billingMonth: string; hasPaidPlan: boolean },
  opts: Options = {},
): Promise<RolloverResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const m = month(input.billingMonth);
  const cap = input.hasPaidPlan ? microCreditsOf(readSetting('ROLLOVER_CAP_CREDITS', opts.env ?? process.env), 'ROLLOVER_CAP_CREDITS') : 0;
  const key = `rollover:${creatorId}:${m}`;
  const w = await atomically(db, async (tx) => {
    // Under the lock, so no entry lands between reading the balance and writing the expiry.
    await lockCreator(tx, creatorId);
    const existing = await byKey(tx, key);
    if (existing) return { entry: existing, duplicate: true };
    // The month's end: the first grant of any later month, if one has been written already. billing_month is
    // YYYY-MM, so later months sort after this one as text.
    const later = await tx.query(
      `select min(id) as id from credit_entries where creator_id = $1 and kind = 'plan_grant' and billing_month > $2`,
      [creatorId, m],
    );
    const cutoff = later.rows[0].id === null ? null : int(later.rows[0].id);
    const atEnd = cutoff === null
      ? await balance(tx, creatorId)
      : int((await tx.query(`select coalesce(sum(micro_credits), 0)::bigint as b from credit_entries where creator_id = $1 and id < $2`, [creatorId, cutoff])).rows[0].b);
    const expire = Math.max(0, atEnd - cap);
    const e: NewEntry = { creatorId, projectId: null, kind: 'rollover_expiry', microCredits: negate(expire), billingMonth: m, idempotencyKey: key };
    return insertOnce(tx, e, () => true);
  });
  return { ...w, expiredMicroCredits: negate(w.entry.microCredits) };
}
