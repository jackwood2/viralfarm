// The credit balance: one per creator, the sum of an append-only table of entries
// (supabase/migrations/20261204060000_credits.sql). See README.md in this folder for what each function
// guarantees. Every amount is a whole number: millionths of a credit, or millionths of a dollar.
import { atomically as atomicallyAt, int, RC, type Db, type Tx } from './db';
import { derive, dueUnexpired, loadEntries, purchaseExpiresAtSql, type Lot } from './buckets';
import { readSetting, type Env } from './config';
import { CreditsError } from './errors';
import { creditsForCost, microCreditsOf } from './money';

/** Every transaction lib/credits opens itself runs at READ COMMITTED, whatever the session default (F4). */
const atomically = <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> => atomicallyAt(db, fn, RC);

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
  | 'rollover_expiry'
  | 'purchase_expiry'
  | 'free_allowance' // REQ-MON-15: the first accounts' free allowance, once per account
  | 'plan_change'; // REQ-MON-16: the new plan's monthly credits at an upgrade (plan credits, no month, no trim)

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
  /** A purchase_expiry: the purchase it expires. */
  expiresEntryId: number | null;
  /** A rollover_expiry: the cap it applied, in millionths of a credit (0 without a paid plan). */
  rolloverCapMicroCredits: number | null;
  /** A purchase: the months after which what is left of it expires (BOUGHT_CREDITS_MONTHS when bought). */
  expiresAfterMonths: number | null;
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
    expiresEntryId: nullableInt(r.expires_entry_id),
    rolloverCapMicroCredits: nullableInt(r.rollover_cap_micro_credits),
    expiresAfterMonths: nullableInt(r.expires_after_months),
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
  expiresEntryId?: number | null;
  rolloverCapMicroCredits?: number | null;
  expiresAfterMonths?: number | null;
};

const COLUMNS =
  'creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, billing_month, returns_entry_id, refund_by, refund_reason, expires_entry_id, rollover_cap_micro_credits, expires_after_months';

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
    e.expiresEntryId ?? null,
    e.rolloverCapMicroCredits ?? null,
    e.expiresAfterMonths ?? null,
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
      `insert into credit_entries (${COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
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

/**
 * SQL: does creator $1 hold a purchase past its expiry instant (judged at $3, default the database's clock; months
 * fallback $2) that no purchase_expiry entry has closed yet?
 */
const DUE_PURCHASE_SQL = `exists (select 1 from credit_entries p
   where p.creator_id = $1 and p.kind = 'purchase'
     and ${purchaseExpiresAtSql('p', '$2')} <= coalesce($3::timestamptz, now())
     and not exists (select 1 from credit_entries x where x.expires_entry_id = p.id))`;

/**
 * REQ-PROD-57: the creator's balance, in millionths of a credit: the sum of their entries, LESS what is left of any
 * purchase already past its expiry instant (C3-2 of docs/verification/credits-gateway-3-2026-12-04.md): computed at the
 * moment of the check, not left until the sweep (expireDuePurchases) writes the expiry entry; that entry then takes
 * exactly that amount, so it changes nothing this function returns. The expiry instant is on the UTC calendar.
 * Fast when nothing is due (one sum, one indexed lookup); otherwise the creator's entries are read once.
 */
export async function balance(db: Db, creatorId: string, opts: Options = {}): Promise<number> {
  uuid(creatorId, 'creatorId');
  const months = readSetting('BOUGHT_CREDITS_MONTHS', opts.env ?? process.env);
  const { rows } = await db.query(
    `select coalesce((select sum(micro_credits) from credit_entries where creator_id = $1), 0)::bigint as b,
            ${DUE_PURCHASE_SQL} as due, now() as now`,
    [creatorId, months, null],
  );
  if (!rows[0].due) return int(rows[0].b);
  const b = derive(await loadEntries(db as Tx, creatorId, months));
  return b.plan + b.free + b.lots.reduce((t, l) => t + l.remaining, 0) - b.deficit - dueUnexpired(b, rows[0].now as Date);
}

/** REQ-PROD-62: may a model call be sent for this creator? Only while the balance (above) is above zero. */
export async function canSpend(db: Db, creatorId: string, opts: Options = {}): Promise<boolean> {
  return (await balance(db, creatorId, opts)) > 0;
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
  const env = opts.env ?? process.env;
  const e = chargeEntry(input, ['voice', 'renderer'], env);
  const price = negate(e.microCredits);
  readSetting('BOUGHT_CREDITS_MONTHS', env);
  try {
    return await atomically(db, async (tx): Promise<UpfrontResult> => {
      // Lock only if the creator has a lock row: a creator without one has no entries, a balance of zero,
      // and a refusal must change nothing. The insert's trigger takes the lock in any case.
      await tx.query(`select 1 from credit_accounts where creator_id = $1 for update`, [e.creatorId]);
      const existing = await byKey(tx, e.idempotencyKey);
      if (existing) return { ok: true, ...sameOrRefuse(existing, e, sameCost(e)) };
      // C3-2: purchases already past their expiry are expired first, under the lock, so the sum the check (and the
      // insert trigger's own check) reads holds nothing expired. Each expiry entry takes what balance() already left out.
      await expirePurchasesTx(tx, e.creatorId, null, env);
      const bal = await balance(tx, e.creatorId, opts);
      if (bal < price) return refusal(bal, price);
      return { ok: true, ...(await insertOnce(tx, e, sameCost(e))) };
    });
  } catch (err) {
    // The trigger's own check refused it (the balance moved between this call's read and its insert,
    // which the lock prevents unless the lock row was created meanwhile). Nothing was written.
    const detail = (err as { detail?: string }).detail;
    if (detail === 'balance_does_not_cover' || detail === 'purchase_expiry_due') return refusal(await balance(db, e.creatorId, opts), price);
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

export type SwapResult =
  | { ok: true; duplicate: boolean; charged: CreditEntry; returned: CreditEntry }
  | { ok: false; balanceMicroCredits: number; priceMicroCredits: number; shortfallMicroCredits: number };

/**
 * REQ-PROD-58, 60, 61 (lib/voice's reconcile): a voice charge taken before the request is replaced by the charge for what
 * the provider reports it billed, in ONE transaction (V5-1 of docs/verification/fix-rounds-2026-12-04.md: as two, a
 * process that died between them left both standing). Under the creator's lock: the billed charge is taken as an upfront
 * charge (key `voice_billed:<entry>`, refused if the balance does not cover it while the first charge is still held:
 * `{ok: false}`, nothing written), then the first charge is returned (`voice_return:<entry>`). Both or neither.
 * Asked again, it writes nothing and returns the same two entries (`duplicate`). Refused (`invalid`, nothing written) for
 * an entry that is not a voice charge, or a charge already returned without this swap (the team returned it by hand).
 */
export async function swapVoiceCharge(db: Db, input: { entryId: number; providerCostUsdMicros: number }, opts: Options = {}): Promise<SwapResult> {
  const id = wholeAtLeast(input.entryId, 1, 'entryId');
  const cost = wholeAtLeast(input.providerCostUsdMicros, 0, 'providerCostUsdMicros');
  return atomically(db, async (tx): Promise<SwapResult> => {
    const { rows } = await tx.query(`select * from credit_entries where id = $1`, [id]);
    if (!rows.length) throw new CreditsError(`no credit entry ${id}`, 'not_found');
    const orig = toEntry(rows[0]);
    if (orig.kind !== 'voice') throw new CreditsError(`only a voice charge can be swapped; entry ${id} is ${orig.kind}`, 'invalid');
    await lockCreator(tx, orig.creatorId);
    const billedKey = `voice_billed:${orig.id}`;
    if ((await byKey(tx, `voice_return:${orig.id}`)) && !(await byKey(tx, billedKey))) {
      throw new CreditsError(`voice charge ${id} was already returned; there is nothing to swap`, 'invalid');
    }
    const c = await chargeUpfront(tx, { creatorId: orig.creatorId, projectId: orig.projectId as string, kind: 'voice', providerCostUsdMicros: cost, idempotencyKey: billedKey }, opts);
    if (!c.ok) return c;
    const r = await returnCharge(tx, { entryId: orig.id });
    return { ok: true, duplicate: c.duplicate && r.duplicate, charged: c.entry, returned: r.entry };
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
  const e = grantEntry(creatorId, m, input.hasPaidPlan, opts.env ?? process.env);
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    const existing = await byKey(tx, e.idempotencyKey);
    if (existing) return sameOrRefuse(existing, e, () => true);
    // Item 6 (the RISK of docs/verification/credits-gateway-3-2026-12-04.md): a month whose predecessor was granted
    // and not turned is started by startBillingMonth, which turns it first; granted here, the turn would come after
    // and trim this grant too (or never come, and the excess carry over untrimmed).
    const prev = prevMonth(m);
    if ((await byKey(tx, `plan_grant:${creatorId}:${prev}`)) && !(await byKey(tx, `rollover:${creatorId}:${prev}`))) {
      throw new CreditsError(`${prev} was granted and not turned: start ${m} with startBillingMonth, which turns ${prev} first`, 'out_of_order');
    }
    return insertOnce(tx, e, () => true);
  });
}

/**
 * The month's grant: `monthlyCredits` when the payment side passes its plan's own amount (decision 103: a list of plans),
 * else PLAN_MONTHLY_CREDITS with a paid plan; FREE_TIER_CREDITS without one.
 */
function grantEntry(creatorId: string, m: string, hasPaidPlan: boolean, env: Env, monthlyCredits?: number): NewEntry {
  const setting = hasPaidPlan ? 'PLAN_MONTHLY_CREDITS' : 'FREE_TIER_CREDITS';
  const amount = hasPaidPlan && monthlyCredits !== undefined
    ? microCreditsOf(wholeAtLeast(monthlyCredits, 0, 'monthlyCredits'), 'monthlyCredits')
    : microCreditsOf(readSetting(setting, env), setting);
  return { creatorId, projectId: null, kind: 'plan_grant', microCredits: amount, billingMonth: m, idempotencyKey: `plan_grant:${creatorId}:${m}` };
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
  opts: Options = {},
): Promise<PurchaseResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  if (input.verified !== true) throw new CreditsError('a purchase is recorded only once the caller has verified the payment', 'invalid');
  const amount = wholeAtLeast(input.microCredits, 1, 'microCredits');
  const key = idemKey(input.idempotencyKey);
  // The months after which it expires are recorded on the purchase: changing BOUGHT_CREDITS_MONTHS later re-dates
  // nothing already bought (RISK of docs/verification/credits-gateway-3-2026-12-04.md).
  const months = readSetting('BOUGHT_CREDITS_MONTHS', opts.env ?? process.env);
  if (!input.hasPaidPlan) return { ok: false, reason: 'no_paid_plan' };
  const e: NewEntry = { creatorId, projectId: null, kind: 'purchase', microCredits: amount, idempotencyKey: key, expiresAfterMonths: months };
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
// The month's turn, and bought credits' own expiry (REQ-MON-14 as amended 2026-12-04)
// ----------------------------------------------------------------------------------------------
export interface RolloverResult extends Written {
  /** Millionths of a credit that did not carry over (0 or more). */
  expiredMicroCredits: number;
}

/** The cap a turn applies: `capCredits` if given (a plan's own cap), else ROLLOVER_CAP_CREDITS; 0 without a paid plan. */
function capOf(hasPaidPlan: boolean, capCredits: number | undefined, env: Env): number {
  if (!hasPaidPlan) return 0;
  if (capCredits !== undefined) return microCreditsOf(wholeAtLeast(capCredits, 0, 'capCredits'), 'capCredits');
  return microCreditsOf(readSetting('ROLLOVER_CAP_CREDITS', env), 'ROLLOVER_CAP_CREDITS');
}

/** The turn, inside a transaction holding the creator's lock. */
async function turnTx(tx: Tx, creatorId: string, m: string, cap: number, env: Env): Promise<RolloverResult> {
  const key = `rollover:${creatorId}:${m}`;
  const existing = await byKey(tx, key);
  if (existing) return { entry: existing, duplicate: true, expiredMicroCredits: negate(existing.microCredits) };
  // Purchases due to expire are expired first (their own rule); it changes no plan credit.
  await expirePurchasesTx(tx, creatorId, null, env);
  const { plan } = derive(await loadEntries(tx, creatorId, readSetting('BOUGHT_CREDITS_MONTHS', env)));
  const expire = Math.max(0, plan - cap);
  const e: NewEntry = { creatorId, projectId: null, kind: 'rollover_expiry', microCredits: negate(expire), billingMonth: m, rolloverCapMicroCredits: cap, idempotencyKey: key };
  const w = await insertOnce(tx, e, () => true);
  return { ...w, expiredMicroCredits: negate(w.entry.microCredits) };
}

/**
 * REQ-MON-14, the turn of `billingMonth`: the PLAN credits the creator holds above the cap (`capCredits`, else
 * ROLLOVER_CAP_CREDITS; 0 without a paid plan) expire, AS THE BALANCE STANDS WHEN THE TURN RUNS (the owner's rule,
 * 2026-12-04): nothing is computed as of a past month's end. Plan credits are everything but bought credits: grants,
 * refunds, voice returns of plan credits. Bought credits are never counted or expired here (expirePurchases). A
 * deficit is left as it is. One entry per creator and month (of zero when nothing expires), so a turn run again is a
 * replay; a turn run late, or for several missed months at once, removes the excess once and then finds nothing more.
 * Purchases past BOUGHT_CREDITS_MONTHS are expired in the same transaction. Takes the creator's lock first, so a charge
 * committed while it waits is counted.
 */
export async function rollover(
  db: Db,
  input: { creatorId: string; billingMonth: string; hasPaidPlan: boolean; capCredits?: number },
  opts: Options = {},
): Promise<RolloverResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const m = month(input.billingMonth);
  const env = opts.env ?? process.env;
  const cap = capOf(input.hasPaidPlan, input.capCredits, env);
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    const existing = await byKey(tx, `rollover:${creatorId}:${m}`);
    if (!existing) {
      // Item 6: the old order (next month's grant, then this turn) would trim the new grant as it stands. Refused:
      // startBillingMonth turns first, then grants.
      const { rows } = await tx.query(
        `select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' and billing_month > $2 order by billing_month limit 1`,
        [creatorId, m],
      );
      if (rows.length) {
        throw new CreditsError(`${rows[0].billing_month as string} is granted already: turning ${m} now would trim that grant; months are started with startBillingMonth`, 'out_of_order');
      }
    }
    return turnTx(tx, creatorId, m, cap, env);
  });
}

function prevMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
}

export interface BillingMonthResult {
  /** The month's grant (the existing one when `duplicate`). */
  grant: Written;
  /** The turn of the month before, written now; null when that month had been turned already, or on a replay. */
  turn: RolloverResult | null;
  /** True when the month had been started already: nothing was written. */
  duplicate: boolean;
}

/**
 * The one operation the payment side calls when a plan payment for `billingMonth` arrives (REQ-MON-12, 14):
 * atomically, the turn of the month before (plan credits above the cap expire, as the balance stands now; skipped if
 * that month was turned already) and then the month's grant. Idempotent per creator and billing month: called again,
 * it writes nothing and returns the grant. The cap is the plan's (`capCredits`), else ROLLOVER_CAP_CREDITS; after a
 * downgrade the lower plan's cap applies and the excess expires. Without a paid plan every plan credit expires and the
 * grant is FREE_TIER_CREDITS (0 for now, DECISIONS-PENDING 83). `monthlyCredits` is the plan's own monthly amount
 * (decision 103: the payment side passes the amount of the plan the invoice paid for); else PLAN_MONTHLY_CREDITS.
 */
export async function startBillingMonth(
  db: Db,
  input: { creatorId: string; billingMonth: string; hasPaidPlan: boolean; capCredits?: number; monthlyCredits?: number },
  opts: Options = {},
): Promise<BillingMonthResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const m = month(input.billingMonth);
  const env = opts.env ?? process.env;
  const cap = capOf(input.hasPaidPlan, input.capCredits, env);
  const g = grantEntry(creatorId, m, input.hasPaidPlan, env, input.monthlyCredits); // settings read before anything is written
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    const existing = await byKey(tx, g.idempotencyKey);
    if (existing) return { grant: { entry: existing, duplicate: true }, turn: null, duplicate: true };
    const prev = prevMonth(m);
    const turned = await byKey(tx, `rollover:${creatorId}:${prev}`);
    const turn = turned ? null : await turnTx(tx, creatorId, prev, cap, env);
    const grant = await insertOnce(tx, g, () => true);
    return { grant, turn, duplicate: false };
  });
}

export interface PlanEndResult {
  /** The billing month whose turn the end applied: the creator's latest granted month; null when none was ever granted. */
  month: string | null;
  /** The turn written now, or the one written by an earlier end (when `duplicate`); null when nothing was granted. */
  turn: RolloverResult | null;
  /** True when the latest month had been turned already (the end told twice, or late): nothing was written. */
  duplicate: boolean;
}

/**
 * Decisions 102 and 112 (REQ-MON-14): the creator's plan has ended (cancelled and its last paid period over, or lapsed
 * unpaid). The plan credits the creator holds above `keepCredits` (the ended plan's PLAN_END_KEEP_CREDITS: 0, or a
 * number kept with no time limit; NOT the rollover cap) expire ONCE, as the balance stands now, and NOTHING is granted;
 * what remains stays with no time limit (nothing turns a month again until the creator pays for a plan again). Bought
 * credits are never counted or expired here.
 *
 * It is the turn of the creator's latest granted month, without the next month's grant: one `rollover_expiry` entry
 * keyed `rollover:<creator>:<month>`, recording `keepCredits` as the cap it applied. So it is idempotent (told twice,
 * or at once from two notices: one entry), and a later startBillingMonth for the next month finds that month turned
 * and does not turn it again. A grant that arrives after the end (a late invoice notice) is a later month: calling
 * endPlan again turns it, so the result does not depend on the order notices arrive in. The caller decides that the
 * plan has ended and that no other plan of the creator continues; this function does not look at payments.
 */
export async function endPlan(db: Db, input: { creatorId: string; keepCredits: number }, opts: Options = {}): Promise<PlanEndResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const env = opts.env ?? process.env;
  const cap = microCreditsOf(wholeAtLeast(input.keepCredits, 0, 'keepCredits'), 'keepCredits'); // checked before anything is written
  readSetting('BOUGHT_CREDITS_MONTHS', env);
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    const { rows } = await tx.query(
      `select billing_month from credit_entries where creator_id = $1 and kind = 'plan_grant' order by billing_month desc limit 1`,
      [creatorId],
    );
    if (!rows.length) return { month: null, turn: null, duplicate: false };
    const m = rows[0].billing_month as string;
    const existing = await byKey(tx, `rollover:${creatorId}:${m}`);
    if (existing) return { month: m, turn: { entry: existing, duplicate: true, expiredMicroCredits: negate(existing.microCredits) }, duplicate: true };
    return { month: m, turn: await turnTx(tx, creatorId, m, cap, env), duplicate: false };
  });
}

/** Writes a purchase_expiry for every purchase of the creator due by `now` (null: the database's clock) and not expired. */
async function expirePurchasesTx(tx: Tx, creatorId: string, now: Date | null, env: Env): Promise<Written[]> {
  const months = readSetting('BOUGHT_CREDITS_MONTHS', env);
  // Fast when nothing is due (the usual case): the entries are read only when a purchase is.
  const q = (await tx.query(`select ${DUE_PURCHASE_SQL} as due, coalesce($3::timestamptz, now()) as now`, [creatorId, months, now])).rows[0];
  if (!q.due) return [];
  const at: Date = q.now;
  const { lots } = derive(await loadEntries(tx, creatorId, months));
  const out: Written[] = [];
  for (const lot of lots) {
    if (lot.expired || lot.expiresAt.getTime() > at.getTime()) continue;
    const e: NewEntry = {
      creatorId, projectId: null, kind: 'purchase_expiry', microCredits: negate(lot.remaining),
      expiresEntryId: lot.purchaseEntryId, idempotencyKey: `purchase_expiry:${lot.purchaseEntryId}`,
    };
    out.push(await insertOnce(tx, e, (x) => x.expiresEntryId === lot.purchaseEntryId));
  }
  return out;
}

/**
 * REQ-MON-14 (amended): what is left of each purchase of the creator BOUGHT_CREDITS_MONTHS (default 12) after it was
 * bought expires, by one purchase_expiry entry per purchase (of zero when nothing is left). Idempotent: a purchase
 * expired already is not touched again. What is left is what spending had not drawn by the expiry time (spending
 * draws plan credits first, then the oldest purchase; lib/credits/buckets.ts), so a sweep that runs late expires
 * exactly that. `now` (default: the database's clock) is for tests and for a sweep judged at a stated instant.
 */
export async function expirePurchases(db: Db, input: { creatorId: string; now?: Date }, opts: Options = {}): Promise<Written[]> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const env = opts.env ?? process.env;
  readSetting('BOUGHT_CREDITS_MONTHS', env);
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    return expirePurchasesTx(tx, creatorId, input.now ?? null, env);
  });
}

/** expirePurchases for every creator with a purchase due and not yet expired: for the ops side to run on a timer. */
export async function expireDuePurchases(db: Db, input: { now?: Date } = {}, opts: Options = {}): Promise<{ creators: number; expired: Written[] }> {
  const env = opts.env ?? process.env;
  const months = readSetting('BOUGHT_CREDITS_MONTHS', env);
  const { rows } = await db.query(
    `select distinct p.creator_id from credit_entries p
      where p.kind = 'purchase' and ${purchaseExpiresAtSql('p', '$1')} <= coalesce($2::timestamptz, now())
        and not exists (select 1 from credit_entries x where x.expires_entry_id = p.id)`,
    [months, input.now ?? null],
  );
  const expired: Written[] = [];
  for (const r of rows) expired.push(...(await expirePurchases(db, { creatorId: r.creator_id as string, now: input.now }, opts)));
  return { creators: rows.length, expired };
}

export interface BalanceParts {
  /** The balance, the one number the creator sees (balance()): the sum of the entries less what has expired. */
  balanceMicroCredits: number;
  /** Plan credits held (grants, refunds; what the month's turn caps). */
  planMicroCredits: number;
  /** What is left of purchases not past their expiry instant. */
  boughtMicroCredits: number;
  /** What is left of the free allowance (REQ-MON-15): never trimmed or expired. */
  freeMicroCredits: number;
  /** The deficit (0 or more): filled first by whatever arrives. */
  deficitMicroCredits: number;
  /** Every purchase, oldest first. */
  purchases: Lot[];
}

/**
 * How the balance is made up (for the team and the payment side; the creator sees one number). Derived from the
 * entries in order (lib/credits/buckets.ts): balance = plan + free + bought - deficit.
 */
export async function balanceParts(db: Db, creatorId: string, opts: Options = {}): Promise<BalanceParts> {
  uuid(creatorId, 'creatorId');
  const rows = await loadEntries(db as Tx, creatorId, readSetting('BOUGHT_CREDITS_MONTHS', opts.env ?? process.env));
  const at: Date = (await db.query(`select now() as now`)).rows[0].now;
  const d = derive(rows);
  // C3-2: a purchase past its expiry instant counts for nothing, before its expiry entry is written.
  const bought = d.lots.reduce((t, l) => t + l.remaining, 0) - dueUnexpired(d, at);
  return { balanceMicroCredits: d.plan + d.free + bought - d.deficit, planMicroCredits: d.plan, boughtMicroCredits: bought, freeMicroCredits: d.free, deficitMicroCredits: d.deficit, purchases: d.lots };
}

// ----------------------------------------------------------------------------------------------
// REQ-MON-15: the free allowance of the first accounts; REQ-MON-16: an upgrade's grant
// ----------------------------------------------------------------------------------------------

/** FREE_ALLOWANCE_ACCOUNTS (how many accounts may receive the free allowance): 0 when unset, so nobody receives it. */
export function freeAllowanceAccounts(env: Env = process.env): number {
  const raw = env.FREE_ALLOWANCE_ACCOUNTS;
  if (raw === undefined || raw.trim() === '') return 0;
  const s = raw.trim();
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) throw new CreditsError(`FREE_ALLOWANCE_ACCOUNTS must be a whole number of at least 0, got "${raw}"`, 'config');
  return Number(s);
}

/** FREE_TIER_CREDITS as the free allowance's amount: 0 when unset (decision 83: no free credits unless the owner sets it). */
function freeAllowanceCredits(env: Env): number {
  const raw = env.FREE_TIER_CREDITS;
  if (raw === undefined || raw.trim() === '') return 0;
  return readSetting('FREE_TIER_CREDITS', env);
}

/** The advisory lock key every free-allowance grant takes (a fixed number; nothing else in the code base uses it). */
const FREE_ALLOWANCE_LOCK = 7_015_015_015;

export type FreeAllowanceResult =
  | { given: true; seq: number; entry: CreditEntry; duplicate: boolean }
  | { given: false; why: 'off' | 'count_reached' };

/**
 * REQ-MON-15: gives the free allowance (FREE_TIER_CREDITS whole credits, kind `free_allowance`) to a creator whose email
 * the caller has seen confirmed, if fewer than FREE_ALLOWANCE_ACCOUNTS accounts have received it. At most once per
 * account (free_allowance_grants.creator_id is unique; asked again it returns the first grant, `duplicate: true`), and
 * the count is never passed: every grant takes one transaction-level advisory lock first, so grants happen one at a
 * time and the count read under it is exact (free_allowance_grants.seq, unique, from 1, is the order of the accounts).
 * Both settings at 0 (or unset): nothing is given. The caller must call it only for a confirmed account; it does not
 * look at the email. The advisory lock is always taken before the creator's (the insert trigger's), so two grants cannot
 * wait on each other. Called inside a caller's transaction, the lock is held until that transaction ends.
 */
export async function grantFreeAllowance(db: Db, input: { creatorId: string }, opts: Options = {}): Promise<FreeAllowanceResult> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const env = opts.env ?? process.env;
  const accounts = freeAllowanceAccounts(env);
  const credits = freeAllowanceCredits(env);
  return atomically(db, async (tx) => {
    // One grant at a time, across every creator (an advisory lock: service_role holds no UPDATE on the table, which a
    // table lock in this mode would need). Released at the transaction's end.
    await tx.query(`select pg_advisory_xact_lock($1)`, [FREE_ALLOWANCE_LOCK]);
    const had = await tx.query(`select seq, credit_entry_id from public.free_allowance_grants where creator_id = $1`, [creatorId]);
    if (had.rows.length) {
      const e = (await tx.query(`select * from credit_entries where id = $1`, [had.rows[0].credit_entry_id])).rows[0];
      return { given: true as const, seq: int(had.rows[0].seq), entry: toEntry(e), duplicate: true };
    }
    if (accounts <= 0 || credits <= 0) return { given: false as const, why: 'off' as const };
    const n = int((await tx.query(`select count(*) as n from public.free_allowance_grants`)).rows[0].n);
    if (n >= accounts) return { given: false as const, why: 'count_reached' as const };
    const amount = microCreditsOf(credits, 'FREE_TIER_CREDITS');
    const w = await insertOnce(tx, { creatorId, projectId: null, kind: 'free_allowance', microCredits: amount, idempotencyKey: `free_allowance:${creatorId}` }, () => true);
    await tx.query(
      `insert into public.free_allowance_grants (seq, creator_id, credit_entry_id, micro_credits) values ($1, $2, $3, $4)`,
      [n + 1, creatorId, w.entry.id, amount],
    );
    return { given: true as const, seq: n + 1, entry: w.entry, duplicate: w.duplicate };
  });
}

/**
 * REQ-PROD-38 (decision 115) with REQ-MON-15: the server has seen this creator's email confirmed by Supabase Auth (the
 * user's `email_confirmed_at`, from Auth itself, never from the browser). In one transaction: creators.email_confirmed_at
 * is recorded if it was not (`first`), and the free allowance is given if the account is among the first
 * FREE_ALLOWANCE_ACCOUNTS (grantFreeAllowance: once, never past the count). Safe to repeat and to call many at once.
 */
export async function noteEmailConfirmed(
  db: Db,
  input: { creatorId: string; confirmedAt: Date },
  opts: Options = {},
): Promise<{ first: boolean; allowance: FreeAllowanceResult }> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  if (!(input.confirmedAt instanceof Date) || Number.isNaN(input.confirmedAt.getTime())) throw new CreditsError('confirmedAt must be a date', 'invalid');
  return atomically(db, async (tx) => {
    const set = await tx.query(
      `update public.creators set email_confirmed_at = $2 where id = $1 and email_confirmed_at is null returning id`,
      [creatorId, input.confirmedAt],
    );
    if (!set.rows.length && !(await tx.query(`select 1 from public.creators where id = $1`, [creatorId])).rows.length) {
      throw new CreditsError(`no creator ${creatorId}`, 'not_found');
    }
    return { first: set.rows.length > 0, allowance: await grantFreeAllowance(tx, { creatorId }, opts) };
  });
}

/** Who received the free allowance, in order (for the team's page: REQ-MON-15 "how many have been given and to whom"). */
export async function freeAllowanceGrants(db: Db): Promise<{ seq: number; creatorId: string; microCredits: number; at: Date }[]> {
  const { rows } = await db.query(`select seq, creator_id, micro_credits, granted_at from public.free_allowance_grants order by seq`);
  return rows.map((r) => ({ seq: int(r.seq), creatorId: r.creator_id as string, microCredits: int(r.micro_credits), at: r.granted_at as Date }));
}

/**
 * REQ-MON-16, an upgrade: the new plan's monthly credits (`monthlyCredits`, whole credits) added as plan credits, kind
 * `plan_change`, keyed by the paid invoice (`sourceKey`), with NO trim of what the creator holds (the row: "the trim to
 * the rollover cap of REQ-MON-14 is not applied at an upgrade") and no billing month (the next regular month's turn trims
 * them like any plan credits). Idempotent by the key. The caller (lib/payments) decides that the invoice is a paid
 * upgrade of a configured plan.
 */
export async function grantPlanChange(db: Db, input: { creatorId: string; monthlyCredits: number; sourceKey: string }): Promise<Written> {
  const creatorId = uuid(input.creatorId, 'creatorId');
  const amount = microCreditsOf(wholeAtLeast(input.monthlyCredits, 0, 'monthlyCredits'), 'monthlyCredits');
  const key = idemKey(`plan_change:${idemKey(input.sourceKey)}`);
  return atomically(db, async (tx) => {
    await lockCreator(tx, creatorId);
    return insertOnce(tx, { creatorId, projectId: null, kind: 'plan_change', microCredits: amount, idempotencyKey: key }, (x) => x.microCredits === amount);
  });
}
