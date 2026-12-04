// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-PROD-44, REQ-PROD-31, REQ-TECH-22,
// REQ-TECH-24.
//
// reserve() replays a key that already has a reservation and returns { granted: true } whatever that
// reservation's state now is (open, settled or released). runReserved() treats every { granted: true }
// as "budget is held" and makes the provider call. So retrying an operation outside a job with the same
// key — the normal reaction to a provider error or a lost response — calls the paid provider again
// with no open reservation behind it:
//  - after a failure (reservation released), the call runs even when the cap has no room left, and is
//    not charged: an operation that REQ-PROD-44 says "is blocked and never runs" runs, free;
//  - after a success (reservation settled), the call runs again and its cost is written nowhere, not
//    even to the internal cost log that REQ-TECH-24 says holds "every provider call's actual cost".
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { runReserved, reserve, getSpendVsCap, type ProviderOutcome } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('vretry')));
afterAll(async () => t?.drop());

const input = (channelId: string, operationKey: string) => ({
  channelId, capKind: 'manual' as const, worstCaseCostMicros: usd(6), operationKey, provider: 'llm', unit: 'tokens',
});

describe('verify: retrying runReserved with the same operation key', () => {
  it('after a failed call, a retry on a cap with no room left is blocked and never reaches the provider', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const ch = channelIds[0];
    const key = 'timeline-' + randomUUID();

    await expect(runReserved(t.pool, input(ch, key), async () => { throw new Error('provider 529'); })).rejects.toThrow(/529/);
    // Meanwhile the cap fills up with other work.
    const other = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: 'other-' + randomUUID() });
    expect(other.granted).toBe(true);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual.remainingCredits).toBe(0);

    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', value: 'timeline', costMicros: usd(5), unitsUsed: 500 }));
    const out = await runReserved(t.pool, input(ch, key), provider);
    expect(provider).not.toHaveBeenCalled();
    expect(out.status).toBe('blocked');
  });

  it('after a successful call whose answer was lost, a retry does not pay the provider again without logging it', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const ch = channelIds[0];
    const key = 'caption-' + randomUUID();
    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', value: 'caption', costMicros: usd(2), unitsUsed: 200 }));

    await runReserved(t.pool, input(ch, key), provider);
    await runReserved(t.pool, input(ch, key), provider); // the caller retries: it never saw the first answer

    const log = await t.pool.query(`select count(*)::int as n, coalesce(sum(cost_micros), 0)::int as cost from cost_log where operation_key = $1`, [key]);
    // Either the provider was called once, or every call it made is in the cost log.
    expect({ providerCalls: provider.mock.calls.length, costLogRows: log.rows[0].n }).toSatisfy(
      (x: { providerCalls: number; costLogRows: number }) => x.providerCalls === x.costLogRows,
    );
  });

});
