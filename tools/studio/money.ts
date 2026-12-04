// The studio's money guard. Two walls, both from the spend limit (STUDIO_SPEND_LIMIT_USD):
//
// 1. The running total (`SpendBook`, a small file under the data folder, kept across restarts): every model request the
//    gateway measured (agent and screening; a call it could not measure counts STUDIO_UNMEASURED_CALL_USD), plus what the
//    voice and render tools reported taking, converted back to dollars at CREDIT_COVERS_USD_MICROS. Once it reaches the
//    limit, the gateway's Charger answers canSpend = false for every creator: every further model request is refused.
// 2. The test customer's credits: they are never given more than the limit, less what was spent, buys
//    (`creditHeadroom`), so the balance reaches zero (and the gateway, the voice and the renderer refuse) at the limit.
//
// Neither wall can stop a request already sent: the last request may pass the limit by its own cost.
import fs from 'node:fs';
import path from 'node:path';
import type { Charger, CloseCall, MeasuredCall } from '../../lib/gateway';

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
 * The gateway's Charger: the real one (lib/screening's ScreeningCharger around lib/credits' CreditsCharger), with the
 * running total kept beside it and every request refused once the total reaches the limit.
 */
export class SpendGuardCharger implements Charger {
  constructor(private readonly inner: Charger, private readonly book: SpendBook, private readonly unmeasuredUsdMicros: number, private readonly log: (e: Record<string, unknown>) => void) {}

  async canSpend(creatorId: string): Promise<boolean> {
    if (this.book.reached()) {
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
