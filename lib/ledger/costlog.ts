// The internal cost log (REQ-TECH-24) and alerts for the team (REQ-TECH-21, 26).
// Both are single inserts, so they work with a pool, or a client in or out of a transaction.
import type { Db } from './db';
import { assertWhole } from './money';

export interface CostLogInput {
  jobId?: string;
  stage?: string;
  /** Which attempt at the stage made the call (1, 2 or 3). */
  attempt?: number;
  operationKey?: string;
  /** Who was called, e.g. the LLM or TTS provider's name. */
  provider: string;
  /** What unitsUsed counts: tokens, characters, seconds. */
  unit: string;
  unitsUsed: number;
  /** What the provider actually charged, in millionths of a dollar. */
  costMicros: number;
  /** 'cap' when the cost was recorded against a creator's cap; 'viralfarm' when ViralFarm bore it
   * (screening, a failed or abandoned attempt, a rerun, a settle after release). */
  borneBy: 'cap' | 'viralfarm';
  /**
   * How much of costMicros was charged to the cap (REQ-TECH-24, 21); the rest is ViralFarm's. Only on a
   * 'cap' row, where it defaults to all of it; a 'viralfarm' row charges nothing. settle passes the
   * reserved amount when the cost is above it.
   */
  chargedMicros?: number;
  /**
   * The caller's identity for this one provider call (for example `attempt:2`, or a request id). The
   * same (operationKey, callId) is logged once: a second report of it writes nothing. Without a
   * callId every report is a new row.
   */
  callId?: string;
}

/**
 * Every provider call's actual cost, whoever bears it. Screening and failed attempts go only here.
 * Returns false only when a callId was given and that call is already in the log (nothing written).
 */
export async function logProviderCost(db: Db, e: CostLogInput): Promise<boolean> {
  assertWhole(e.unitsUsed, 'unitsUsed');
  assertWhole(e.costMicros, 'costMicros');
  const charged = e.chargedMicros ?? (e.borneBy === 'cap' ? e.costMicros : 0);
  assertWhole(charged, 'chargedMicros');
  if (charged > e.costMicros) throw new RangeError(`chargedMicros (${charged}) is more than the cost (${e.costMicros})`);
  if (e.borneBy !== 'cap' && charged !== 0) throw new RangeError('a cost ViralFarm bore charges nothing to a cap');
  const r = await db.query(
    `insert into cost_log (job_id, stage, attempt, operation_key, provider, unit, units_used, cost_micros, borne_by, call_id,
                           charged_micros, viralfarm_micros)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict do nothing
     returning id`,
    [e.jobId ?? null, e.stage ?? null, e.attempt ?? null, e.operationKey ?? null, e.provider, e.unit, e.unitsUsed, e.costMicros, e.borneBy, e.callId ?? null,
     charged, e.costMicros - charged],
  );
  return r.rows.length === 1;
}

/** An alert row. How the team is told about it (email, chat) is not decided. */
export async function raiseAlert(
  db: Db,
  a: { kind: string; jobId?: string; operationKey?: string; detail?: Record<string, number | string | boolean | null> },
): Promise<void> {
  await db.query(`insert into alerts (kind, job_id, operation_key, detail) values ($1, $2, $3, $4)`, [
    a.kind,
    a.jobId ?? null,
    a.operationKey ?? null,
    JSON.stringify(a.detail ?? {}),
  ]);
}
