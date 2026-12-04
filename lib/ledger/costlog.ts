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
}

/** Every provider call's actual cost, whoever bears it. Screening and failed attempts go only here. */
export async function logProviderCost(db: Db, e: CostLogInput): Promise<void> {
  assertWhole(e.unitsUsed, 'unitsUsed');
  assertWhole(e.costMicros, 'costMicros');
  await db.query(
    `insert into cost_log (job_id, stage, attempt, operation_key, provider, unit, units_used, cost_micros, borne_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [e.jobId ?? null, e.stage ?? null, e.attempt ?? null, e.operationKey ?? null, e.provider, e.unit, e.unitsUsed, e.costMicros, e.borneBy],
  );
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
