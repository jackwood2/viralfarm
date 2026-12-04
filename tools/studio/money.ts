// The studio's money guard. Two walls, both from the spend limit (STUDIO_SPEND_LIMIT_USD):
//
// 1. The running total: what the DATABASE records as provider cost (`spentFromDatabase`: every model and screening
//    request charged, every voice and render charge less voice returns, every request abandoned with a measured cost not
//    yet charged, and STUDIO_UNMEASURED_CALL_USD for each request abandoned with nothing measured), or the file kept
//    beside it (`SpendBook`, spend.json, a cache) if that says more. Deleting or editing the file cannot make the limit
//    forget what the database records (S3), and a voice or render charge counts the moment it is taken, not when the
//    tool returns (S4). Once it reaches the limit, the gateway's Charger answers canSpend = false for every creator:
//    every further model request is refused.
// 2. The test customer's credits: they are never given more than the limit, less what was spent, buys
//    (`creditHeadroom`), so the balance reaches zero (and the gateway, the voice and the renderer refuse) at the limit.
//
// Neither wall can stop a request already sent: the last request may pass the limit by its own cost.
import fs from 'node:fs';
import path from 'node:path';
import type { Charger, CloseCall, MeasuredCall } from '../../lib/gateway';

/** Anything that runs a query (a pg Pool). */
export interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

/** What the database records as spent with the providers, millionths of a dollar. */
export interface DatabaseSpend {
  /** Model and screening requests charged (entries of kind model and screening). */
  modelUsdMicros: number;
  /** Requests abandoned with a measured cost that is not yet on the balance (a charge pending). */
  pendingUsdMicros: number;
  /** Requests abandoned with nothing measured, each counted at STUDIO_UNMEASURED_CALL_USD. */
  unmeasuredCalls: number;
  unmeasuredUsdMicros: number;
  /** Voice and render charges, less voice charges returned. */
  toolsUsdMicros: number;
  totalUsdMicros: number;
}

/**
 * The provider cost the database records, for every customer of the studio's database (a dry session's stand-in costs
 * included: counting them only makes the limit stricter).
 */
export async function spentFromDatabase(db: Queryable, unmeasuredCallUsdMicros: number): Promise<DatabaseSpend> {
  const e = (await db.query(
    `select coalesce(sum(provider_cost_usd_micros) filter (where kind in ('model', 'screening')), 0)::bigint::text as model,
            coalesce(sum(provider_cost_usd_micros) filter (where kind in ('voice', 'renderer', 'voice_return')), 0)::bigint::text as tools
       from public.credit_entries`,
  )).rows[0];
  const c = (await db.query(
    `select coalesce(sum(cost_usd_micros), 0)::bigint::text as pending, (count(*) filter (where cost_usd_micros is null))::int as unmeasured
       from public.credit_model_calls where outcome = 'abandoned' and entry_id is null`,
  )).rows[0];
  const modelUsdMicros = Number(e.model);
  const toolsUsdMicros = Math.max(0, Number(e.tools));
  const pendingUsdMicros = Number(c.pending);
  const unmeasuredCalls = Number(c.unmeasured);
  const unmeasuredUsdMicros = unmeasuredCalls * unmeasuredCallUsdMicros;
  return { modelUsdMicros, pendingUsdMicros, unmeasuredCalls, unmeasuredUsdMicros, toolsUsdMicros, totalUsdMicros: modelUsdMicros + pendingUsdMicros + unmeasuredUsdMicros + toolsUsdMicros };
}

/** The limit's view: the larger of the database's record and the file's (the file is at most a cache). */
export class SpendLimit {
  constructor(readonly book: SpendBook, private readonly db: Queryable, private readonly unmeasuredCallUsdMicros: number) {}

  database(): Promise<DatabaseSpend> {
    return spentFromDatabase(this.db, this.unmeasuredCallUsdMicros);
  }

  async total(): Promise<number> {
    return Math.max(this.book.total(), (await this.database()).totalUsdMicros);
  }

  async reached(): Promise<boolean> {
    return (await this.total()) >= this.book.limitUsdMicros;
  }

  /** What the page shows: the database's figures when they are the larger, else the file's; both kept. */
  async totals(): Promise<SpendTotals & { totalUsdMicros: number; limitUsdMicros: number; reached: boolean; source: 'database' | 'file'; database: DatabaseSpend; file: SpendTotals }> {
    const file = this.book.totals();
    const db = await this.database();
    const fromDb = db.totalUsdMicros >= file.totalUsdMicros;
    const total = Math.max(file.totalUsdMicros, db.totalUsdMicros);
    const shown = fromDb
      ? { ...file, modelUsdMicros: db.modelUsdMicros + db.pendingUsdMicros, unmeasuredCalls: db.unmeasuredCalls, unmeasuredUsdMicros: db.unmeasuredUsdMicros, toolsUsdMicros: db.toolsUsdMicros }
      : file;
    return { ...shown, totalUsdMicros: total, limitUsdMicros: this.book.limitUsdMicros, reached: total >= this.book.limitUsdMicros, source: fromDb ? 'database' : 'file', database: db, file };
  }
}

export interface SpendTotals {
  /** What the gateway measured for every model request it closed, millionths of a dollar. */
  modelUsdMicros: number;
  /** Requests closed or abandoned with a measured cost. */
  measuredCalls: number;
  /** Requests abandoned with nothing measured, each counted at STUDIO_UNMEASURED_CALL_USD. */
  unmeasuredCalls: number;
  unmeasuredUsdMicros: number;
  /** What the voice and render tools took, converted to dollars (an upper bound of their provider cost). */
  toolsUsdMicros: number;
  firstStartedAt: string;
  updatedAt: string;
}

export class SpendBook {
  private t: SpendTotals;
  private readonly counted = new Set<string>();
  constructor(readonly file: string, readonly limitUsdMicros: number) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const now = new Date().toISOString();
    this.t = { modelUsdMicros: 0, measuredCalls: 0, unmeasuredCalls: 0, unmeasuredUsdMicros: 0, toolsUsdMicros: 0, firstStartedAt: now, updatedAt: now };
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SpendTotals>;
      for (const k of ['modelUsdMicros', 'measuredCalls', 'unmeasuredCalls', 'unmeasuredUsdMicros', 'toolsUsdMicros'] as const) {
        const v = raw[k];
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`the spend file ${path.basename(file)} is damaged (${k}); refusing to start rather than forget what was spent`);
        this.t[k] = v;
      }
      if (typeof raw.firstStartedAt === 'string') this.t.firstStartedAt = raw.firstStartedAt;
    }
    this.write();
  }

  totals(): SpendTotals & { totalUsdMicros: number; limitUsdMicros: number; reached: boolean } {
    const total = this.total();
    return { ...this.t, totalUsdMicros: total, limitUsdMicros: this.limitUsdMicros, reached: total >= this.limitUsdMicros };
  }

  total(): number {
    return this.t.modelUsdMicros + this.t.unmeasuredUsdMicros + this.t.toolsUsdMicros;
  }

  reached(): boolean {
    return this.total() >= this.limitUsdMicros;
  }

  /** A measured model request (counted once per call id in this process). */
  addModel(callId: string, usdMicros: number): void {
    if (this.counted.has(callId)) return;
    this.counted.add(callId);
    this.t.modelUsdMicros += Math.max(0, Math.ceil(usdMicros));
    this.t.measuredCalls += 1;
    this.write();
  }

  addUnmeasured(callId: string, usdMicros: number): void {
    if (this.counted.has(callId)) return;
    this.counted.add(callId);
    this.t.unmeasuredCalls += 1;
    this.t.unmeasuredUsdMicros += usdMicros;
    this.write();
  }

  addTools(usdMicros: number): void {
    if (usdMicros <= 0) return;
    this.t.toolsUsdMicros += Math.ceil(usdMicros);
    this.write();
  }

  private write(): void {
    this.t.updatedAt = new Date().toISOString();
    const tmp = `${this.file}.partial`;
    fs.writeFileSync(tmp, JSON.stringify(this.t, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/**
 * The gateway's Charger: the real one (lib/credits' CreditsCharger, which charges screening runs as kind screening), with
 * the running total kept beside it and every request refused once the total (the database's or the file's, the larger)
 * reaches the limit.
 */
export class SpendGuardCharger implements Charger {
  constructor(
    private readonly inner: Charger,
    private readonly book: SpendBook,
    private readonly unmeasuredUsdMicros: number,
    private readonly log: (e: Record<string, unknown>) => void,
    /** The limit's full view (the database's record); without it only the file is consulted. */
    private readonly limit?: SpendLimit,
  ) {}

  async canSpend(creatorId: string): Promise<boolean> {
    if (this.book.reached() || (this.limit && (await this.limit.reached()))) {
      this.log({ event: 'studio.spend_limit_refused', creatorId });
      return false;
    }
    return this.inner.canSpend(creatorId);
  }

  openCall(call: Parameters<Charger['openCall']>[0]): Promise<void> {
    return this.inner.openCall(call);
  }

  async closeCall(call: CloseCall): Promise<void> {
    await this.inner.closeCall(call);
    this.book.addModel(call.callId, call.costUsdMicros);
  }

  async abandonCall(call: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void> {
    // Counted before the inner write, which may fail: the provider may have billed it either way.
    if (call.measured) this.book.addModel(call.callId, call.measured.costUsdMicros);
    else this.book.addUnmeasured(call.callId, this.unmeasuredUsdMicros);
    await this.inner.abandonCall(call);
  }
}

/** Millionths of a credit that `usdMicros` of provider cost buys (rounded down). */
export function creditsFor(usdMicros: number, coversUsdMicros: number): number {
  if (usdMicros <= 0) return 0;
  return Number((BigInt(Math.floor(usdMicros)) * 1_000_000n) / BigInt(coversUsdMicros));
}

/** Dollars (millionths) that `microCredits` cover at most: what a tool's credits stand for, rounded up. */
export function usdFor(microCredits: number, coversUsdMicros: number): number {
  if (microCredits <= 0) return 0;
  const a = BigInt(Math.ceil(microCredits)) * BigInt(coversUsdMicros);
  return Number((a + 999_999n) / 1_000_000n);
}

/**
 * How many more millionths of a credit the test customer may be given: what the rest of the limit buys, less what the
 * customer already holds (a deficit holds nothing).
 */
export function creditHeadroom(o: { limitUsdMicros: number; spentUsdMicros: number; balanceMicroCredits: number; coversUsdMicros: number }): number {
  const remaining = creditsFor(o.limitUsdMicros - o.spentUsdMicros, o.coversUsdMicros);
  return Math.max(0, remaining - Math.max(0, o.balanceMicroCredits));
}
