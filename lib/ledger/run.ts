// One paid operation outside a job, start to finish (REQ-PROD-44): for example the timeline call or
// the caption call. Reserve the worst case; only if granted, make the provider call; then record the
// actual cost and release the rest, or, on failure or refusal, release everything and record nothing.
//
// Stages of a job do not use this: their reservation outlives a failed attempt (REQ-TECH-23), so the
// jobs code calls reserve, settle and endJob itself.
import { loadLedgerConfig, type LedgerConfig } from './config';
import { inTransaction, type Db } from './db';
import { reserve, release, settle, type ReserveInput } from './ledger';
import { logProviderCost } from './costlog';

/** What the provider call reports. A refusal is the model declining the request, not an error. */
export type ProviderOutcome<T> =
  | { status: 'ok'; value: T; costMicros: number; unitsUsed: number }
  | { status: 'refused'; reason: string; costMicros: number; unitsUsed: number };

export type RunReservedResult<T> =
  | { status: 'blocked'; requestedCredits: number; remainingCredits: number; shortfallCredits: number }
  | { status: 'done'; value: T; chargedCredits: number; excessCredits: number }
  | { status: 'refused'; reason: string };

/**
 * Pass a pool: the reservation must be committed before the (slow) provider call, so that other
 * operations on the cap see it and are not held waiting on this one's lock for the whole call.
 * A provider call that throws has its reservation released and the error rethrown; its cost is
 * unknown here, so the caller logs it if it can.
 */
export async function runReserved<T>(
  db: Db,
  input: ReserveInput & { operationKey: string; provider: string; unit: string },
  call: () => Promise<ProviderOutcome<T>>,
  config: LedgerConfig = loadLedgerConfig(),
): Promise<RunReservedResult<T>> {
  const r = await reserve(db, input, config);
  if (!r.granted) {
    return { status: 'blocked', requestedCredits: r.requestedCredits, remainingCredits: r.remainingCredits, shortfallCredits: r.shortfallCredits };
  }

  let outcome: ProviderOutcome<T>;
  try {
    outcome = await call();
  } catch (e) {
    await release(db, { operationKey: input.operationKey });
    throw e;
  }

  if (outcome.status === 'refused') {
    await inTransaction(db, async (tx) => {
      await release(tx, { operationKey: input.operationKey });
      await logProviderCost(tx, {
        operationKey: input.operationKey, provider: input.provider, unit: input.unit,
        unitsUsed: outcome.unitsUsed, costMicros: outcome.costMicros, borneBy: 'viralfarm',
      });
    });
    return { status: 'refused', reason: outcome.reason };
  }

  const s = await settle(
    db,
    {
      operationKey: input.operationKey,
      actualCostMicros: outcome.costMicros,
      costLog: { provider: input.provider, unit: input.unit, unitsUsed: outcome.unitsUsed },
    },
    config,
  );
  if (s.outcome !== 'settled') {
    // Released under us (the OPERATION_TIMEOUT backstop fired during the call): nothing charged.
    return { status: 'done', value: outcome.value, chargedCredits: 0, excessCredits: 0 };
  }
  return { status: 'done', value: outcome.value, chargedCredits: s.chargedCredits, excessCredits: s.excessCredits };
}
