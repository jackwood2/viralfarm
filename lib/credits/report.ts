// REQ-TECH-77: per project and per creator, the provider cost in dollars, the credits deducted and the
// difference, by kind of cost (model, voice, renderer, screening). Not per stage.
//
// The formula. For each cost entry:
//   deducted  = -micro_credits                           (millionths of a credit; a voice_return is
//                                                          negative here and counts under voice)
//   value     = deducted / credits_per_usd, rounded to the nearest millionth of a dollar, halves away
//               from zero                                (what those credits sold for, at the
//                                                          CREDITS_PER_USD recorded on the entry)
// and per kind:
//   providerCostUsdMicros = sum of provider_cost_usd_micros
//   microCreditsDeducted  = sum of deducted
//   creditsValueUsdMicros = sum of value
//   differenceUsdMicros   = creditsValueUsdMicros - providerCostUsdMicros
// (deducted micro-credits / credits per dollar = dollar micros, since both sides carry the factor
// 1,000,000.) Each entry is valued at its own recorded rate, so a later change of CREDITS_PER_USD or
// CREDIT_COVERS_USD_MICROS alters no report of past work. Rounding per entry, not per total, makes a
// creator's report exactly the sum of their projects' reports.
//
// Refunds are not a cost of any kind; they are reported apart, as millionths of a credit given back.
// Grants, purchases and expiries are not costs and do not appear.
import { int, type Db } from './db';
import { CreditsError } from './errors';

export type CostKind = 'model' | 'voice' | 'renderer' | 'screening';
export const COST_KINDS: readonly CostKind[] = ['model', 'voice', 'renderer', 'screening'];

export interface CostLine {
  providerCostUsdMicros: number;
  microCreditsDeducted: number;
  creditsValueUsdMicros: number;
  differenceUsdMicros: number;
}

export interface CostReport {
  byKind: Record<CostKind, CostLine>;
  total: CostLine;
  /** Millionths of a credit the team gave back by refunds. */
  refundedMicroCredits: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function report(db: Db, where: string, args: unknown[]): Promise<CostReport> {
  // value per entry: sign(d) * div(2|d| + r, 2r) is round(d / r) with halves away from zero, exactly.
  const { rows } = await db.query(
    `select case when kind = 'voice_return' then 'voice' else kind end as k,
            coalesce(sum(provider_cost_usd_micros), 0)::bigint as cost,
            coalesce(sum(-micro_credits), 0)::bigint as deducted,
            coalesce(sum(sign(-micro_credits) * div(2 * abs(micro_credits)::numeric + credits_per_usd, 2 * credits_per_usd::numeric)), 0)::bigint as value
       from credit_entries
      where ${where} and kind in ('model', 'screening', 'voice', 'renderer', 'voice_return')
      group by 1`,
    args,
  );
  const empty = (): CostLine => ({ providerCostUsdMicros: 0, microCreditsDeducted: 0, creditsValueUsdMicros: 0, differenceUsdMicros: 0 });
  const byKind = { model: empty(), voice: empty(), renderer: empty(), screening: empty() } as Record<CostKind, CostLine>;
  for (const r of rows) {
    const line = byKind[r.k as CostKind];
    line.providerCostUsdMicros = int(r.cost);
    line.microCreditsDeducted = int(r.deducted);
    line.creditsValueUsdMicros = int(r.value);
    line.differenceUsdMicros = line.creditsValueUsdMicros - line.providerCostUsdMicros;
  }
  const total = empty();
  for (const k of COST_KINDS) {
    total.providerCostUsdMicros += byKind[k].providerCostUsdMicros;
    total.microCreditsDeducted += byKind[k].microCreditsDeducted;
    total.creditsValueUsdMicros += byKind[k].creditsValueUsdMicros;
    total.differenceUsdMicros += byKind[k].differenceUsdMicros;
  }
  const ref = await db.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where ${where} and kind = 'refund'`, args);
  return { byKind, total, refundedMicroCredits: int(ref.rows[0].s) };
}

function uuid(v: unknown, what: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new CreditsError(`${what} must be a uuid; got ${String(v)}`, 'invalid');
  return v;
}

/** The project's costs, by kind. With `creatorId`, only that creator's entries for the project. */
export async function projectReport(db: Db, projectId: string, opts: { creatorId?: string } = {}): Promise<CostReport> {
  uuid(projectId, 'projectId');
  if (opts.creatorId === undefined) return report(db, 'project_id = $1', [projectId]);
  return report(db, 'project_id = $1 and creator_id = $2', [projectId, uuid(opts.creatorId, 'creatorId')]);
}

/** The creator's costs over all their projects, by kind. */
export async function creatorReport(db: Db, creatorId: string): Promise<CostReport> {
  return report(db, 'creator_id = $1', [uuid(creatorId, 'creatorId')]);
}
