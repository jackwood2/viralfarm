// One paid operation outside a job, start to finish (REQ-PROD-44): for example the timeline call or
// the caption call. Reserve the worst case; only if granted, make the provider call; then record the
// actual cost and release the rest, or, on failure or refusal, release everything and record nothing.
//
// Stages of a job do not use this: their reservation outlives a failed attempt (REQ-TECH-23), so the
// jobs code calls reserve, settle and endJob itself.
import { randomUUID } from 'node:crypto';
import { loadLedgerConfig, type LedgerConfig } from './config';
import { inTransaction, int, type Db } from './db';
import { reserve, release, settle, type ReserveInput } from './ledger';
import { logProviderCost } from './costlog';
import { uncoveredCalls } from './calls';

/** What the provider call reports. A refusal is the model declining the request, not an error. */
export type ProviderOutcome<T> =
  | { status: 'ok'; value: T; costMicros: number; unitsUsed: number }
  | { status: 'refused'; reason: string; costMicros: number; unitsUsed: number };

export type RunReservedResult<T> =
  | { status: 'blocked'; reason: 'insufficient_budget'; requestedCredits: number; remainingCredits: number; shortfallCredits: number }
  /** The key's earlier run failed, was refused or was swept: this key is finished. Use a new key. */
  | { status: 'blocked'; reason: 'key_released' }
  | { status: 'done'; value: T; chargedCredits: number; excessCredits: number }
  /** The key's earlier run already succeeded and was charged: the provider was not called again.
   * Its value was not kept by the ledger; the caller must have stored it. */
  | { status: 'already_done'; chargedCredits: number }
  | { status: 'refused'; reason: string };

/**
 * Pass a pool: the reservation must be committed before the (slow) provider call, so that other
 * operations on the cap see it and are not held waiting on this one's lock for the whole call.
 *
 * Calling again with the same operationKey (a retry after an error or a lost answer) depends on what
 * the first call left (REQ-TECH-22, REQ-PROD-44):
 * - an open reservation (the first call died mid-call): the hold is still there, so the call goes ahead;
 * - settled: the provider is not called again; returns 'already_done' with what was charged;
 * - released (the first call failed or was refused, or the backstop released it): returns
 *   'blocked' / 'key_released' without calling the provider. A new attempt needs a new key.
 * So the provider is called only while budget is held for it, and every call whose cost is reported
 * reaches the cost log. A provider call that throws has its reservation released and the error
 * rethrown; its cost is unknown here, so the caller logs it with logProviderCost if it can.
 */
export async function runReserved<T>(
  db: Db,
  input: ReserveInput & { operationKey: string; provider: string; unit: string },
  call: () => Promise<ProviderOutcome<T>>,
  config: LedgerConfig = loadLedgerConfig(),
): Promise<RunReservedResult<T>> {
  const r = await reserve(db, input, config);
  if (!r.granted) {
    return {
      status: 'blocked', reason: 'insufficient_budget',
      requestedCredits: r.requestedCredits, remainingCredits: r.remainingCredits, shortfallCredits: r.shortfallCredits,
    };
  }
  if (!r.held) {
    if (r.reservation.state === 'settled') {
      const e = await db.query(`select credits from ledger_entries where kind = 'spend' and reservation_id = $1`, [r.reservation.id]);
      return { status: 'already_done', chargedCredits: e.rows.length ? int(e.rows[0].credits) : 0 };
    }
    return { status: 'blocked', reason: 'key_released' };
  }

  // This call's own identity in the cost log: if another call with the same key settles first, this
  // one's cost is still logged (as ViralFarm's) by settle, and only once.
  const callId = 'run:' + randomUUID();
  let outcome: ProviderOutcome<T>;
  try {
    outcome = await call();
  } catch (e) {
    await release(db, { operationKey: input.operationKey });
    throw e;
  }

  // Provider calls the call recorded in flight under this operation key (REQ-TECH-67, proposed) are counted by
  // this run's row, so never twice; the cost is at least what they count.
  const calls = await uncoveredCalls(db, { operationKey: input.operationKey });
  const costMicros = Math.max(outcome.costMicros, calls.countedMicros);
  const coversCalls = calls.callIds.length ? { coversCalls: calls.callIds } : {};

  if (outcome.status === 'refused') {
    await inTransaction(db, async (tx) => {
      await release(tx, { operationKey: input.operationKey });
      await logProviderCost(tx, {
        operationKey: input.operationKey, provider: input.provider, unit: input.unit,
        unitsUsed: outcome.unitsUsed, costMicros, borneBy: 'viralfarm', callId, ...coversCalls,
      });
    });
    return { status: 'refused', reason: outcome.reason };
  }

  const s = await settle(
    db,
    {
      operationKey: input.operationKey,
      actualCostMicros: costMicros,
      costLog: { provider: input.provider, unit: input.unit, unitsUsed: outcome.unitsUsed, callId, ...coversCalls },
    },
    config,
  );
  if (s.outcome !== 'settled') {
    // Released under us (the OPERATION_TIMEOUT backstop fired during the call): nothing charged; settle
    // logged the cost as ViralFarm's.
    return { status: 'done', value: outcome.value, chargedCredits: 0, excessCredits: 0 };
  }
  // A replay here means another call with this key settled first, while both held the same open
  // reservation: settle logged this call's cost as ViralFarm's (its callId is new) and charged nothing.
  return { status: 'done', value: outcome.value, chargedCredits: s.replay ? 0 : s.chargedCredits, excessCredits: s.replay ? 0 : s.excessCredits };
}
