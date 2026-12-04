// REQ-PROD-44 (library level): before each cost-incurring operation its worst-case cost is reserved;
// if that exceeds remaining budget the operation never runs; on completion the actual cost is recorded
// and the rest released; on failure or refusal the whole reservation is released and nothing recorded;
// remaining budget counts open reservations. "The provider call" here is a stand-in function, so the
// test can prove it is never invoked when the reservation is refused.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { runReserved, reserve, getSpendVsCap, worstCaseLlmCostMicros, worstCaseTtsCostMicros, type ProviderOutcome } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('prod44')));
afterAll(async () => t?.drop());

const counts = async (key: string) =>
  (
    await t.pool.query(
      `select (select count(*) from reservations where operation_key = $1)::int as reservations,
              (select count(*) from ledger_entries where operation_key = $1)::int as entries,
              (select string_agg(state, ',') from reservations where operation_key = $1) as state`,
      [key],
    )
  ).rows[0];

// An LLM call: 2,000 input tokens and max_tokens 1,000 at made-up rates of $3 / $15 per million
// tokens (test values only; real rates must trace to docs/evidence/, REQ-EVID-01).
const RATES = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };
const worstCase = worstCaseLlmCostMicros({ inputTokens: 2_000, maxTokens: 1_000, ...RATES }); // $0.021

describe('REQ-PROD-44 reserve the worst case, then record the actual', () => {
  it('worst-case estimates: an LLM call is input plus max_tokens at the rates; TTS is characters at the rate', () => {
    expect(worstCase).toBe(21_000);
    expect(worstCaseLlmCostMicros({ inputTokens: 1, maxTokens: 0, ...RATES })).toBe(3); // rounded up, never down
    expect(worstCaseTtsCostMicros({ characters: 1_500, microsPerMillionCharacters: 30_000_000 })).toBe(45_000);
    expect(() => worstCaseLlmCostMicros({ inputTokens: -1, maxTokens: 1, ...RATES })).toThrow();
  });

  it('a call whose worst case exceeds remaining budget never reaches the provider, and nothing is recorded', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 2 }); // 2 credits < 3 needed
    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', costMicros: 1, unitsUsed: 1, value: 'x' }));
    const key = 'timeline-' + randomUUID();
    const out = await runReserved(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' }, provider);
    expect(out).toMatchObject({ status: 'blocked', reason: 'insufficient_budget', requestedCredits: 3, remainingCredits: 2, shortfallCredits: 1 });
    expect(provider).not.toHaveBeenCalled();
    expect(await counts(key)).toMatchObject({ reservations: 0, entries: 0 });
    const n = await t.pool.query(`select count(*)::int as n from cost_log where operation_key = $1`, [key]);
    expect(n.rows[0].n).toBe(0);
  });

  it('a completed call records its actual cost and releases the rest; while it runs, remaining counts the reservation', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const ch = channelIds[0];
    const key = 'timeline-' + randomUUID();
    let remainingDuringCall = -1;
    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => {
      remainingDuringCall = (await getSpendVsCap(t.pool, { channelId: ch })).manual.remainingCredits;
      return { status: 'ok', costMicros: 11_500, unitsUsed: 2_600, value: 'the timeline' };
    });
    const out = await runReserved(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' }, provider);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(remainingDuringCall).toBe(7); // 10 - 3 reserved
    expect(out).toMatchObject({ status: 'done', value: 'the timeline', chargedCredits: 2 });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 2, reservedCredits: 0, remainingCredits: 8 });
    expect(await counts(key)).toMatchObject({ reservations: 1, entries: 1, state: 'settled' });
    const log = await t.pool.query(`select borne_by, cost_micros::int as cost from cost_log where operation_key = $1`, [key]);
    expect(log.rows).toEqual([{ borne_by: 'cap', cost: 11_500 }]);
  });

  it('a failed call releases its whole reservation and records nothing against the cap', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const key = 'timeline-' + randomUUID();
    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => {
      throw new Error('provider 529 overloaded');
    });
    await expect(
      runReserved(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' }, provider),
    ).rejects.toThrow(/529/);
    expect(await counts(key)).toMatchObject({ reservations: 1, entries: 0, state: 'released' });
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0, remainingCredits: 10 });
  });

  it('a refused call releases its whole reservation, records nothing against the cap, and logs the cost as ViralFarm\'s', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const key = 'timeline-' + randomUUID();
    const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'refused', reason: 'the model declined the idea', costMicros: 4_000, unitsUsed: 2_100 }));
    const out = await runReserved(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' }, provider);
    expect(out).toEqual({ status: 'refused', reason: 'the model declined the idea' });
    expect(await counts(key)).toMatchObject({ reservations: 1, entries: 0, state: 'released' });
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0, remainingCredits: 10 });
    const log = await t.pool.query(`select borne_by, cost_micros::int as cost from cost_log where operation_key = $1`, [key]);
    expect(log.rows).toEqual([{ borne_by: 'viralfarm', cost: 4_000 }]);
  });

  it('recorded spend never exceeds the cap, even when a call costs more than its worst case', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 3 });
    const key = 'timeline-' + randomUUID();
    const out = await runReserved(
      t.pool,
      { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' },
      async () => ({ status: 'ok', costMicros: usd(9), unitsUsed: 9_000, value: null }),
    );
    expect(out).toMatchObject({ status: 'done', chargedCredits: 3, excessCredits: 6 });
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ capCredits: 3, spentCredits: 3, remainingCredits: 0 });
  });

  describe('a retry with the same operation key', () => {
    const inp = (ch: string, key: string) => ({ channelId: ch, capKind: 'manual' as const, worstCaseCostMicros: worstCase, operationKey: key, provider: 'llm', unit: 'tokens' });

    it('after a success: the provider is not called again, and the first charge is returned', async () => {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
      const key = 'caption-' + randomUUID();
      const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', value: 'c', costMicros: 15_000, unitsUsed: 9 }));
      expect(await runReserved(t.pool, inp(channelIds[0], key), provider)).toMatchObject({ status: 'done', chargedCredits: 2 });
      expect(await runReserved(t.pool, inp(channelIds[0], key), provider)).toEqual({ status: 'already_done', chargedCredits: 2 });
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 2, reservedCredits: 0 });
    });

    it('after a failure or refusal: refused without calling the provider, even when the cap has room', async () => {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const k1 = 'caption-' + randomUUID(), k2 = 'caption-' + randomUUID();
      await runReserved(t.pool, inp(channelIds[0], k1), async () => { throw new Error('provider 500'); }).catch(() => {});
      await runReserved(t.pool, inp(channelIds[0], k2), async () => ({ status: 'refused' as const, reason: 'no', costMicros: 1, unitsUsed: 1 }));
      const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', value: 'c', costMicros: 1, unitsUsed: 1 }));
      expect(await runReserved(t.pool, inp(channelIds[0], k1), provider)).toEqual({ status: 'blocked', reason: 'key_released' });
      expect(await runReserved(t.pool, inp(channelIds[0], k2), provider)).toEqual({ status: 'blocked', reason: 'key_released' });
      expect(provider).not.toHaveBeenCalled();
    });

    it('after a caller that died mid-call (reservation still open): the retry goes ahead on the hold already there', async () => {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 3 });
      const key = 'caption-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worstCase, operationKey: key }); // the first run got this far
      const provider = vi.fn(async (): Promise<ProviderOutcome<string>> => ({ status: 'ok', value: 'c', costMicros: 20_000, unitsUsed: 9 }));
      expect(await runReserved(t.pool, inp(channelIds[0], key), provider)).toMatchObject({ status: 'done', chargedCredits: 2 });
      expect(provider).toHaveBeenCalledTimes(1);
      const log = await t.pool.query(`select borne_by from cost_log where operation_key = $1`, [key]);
      expect(log.rows).toEqual([{ borne_by: 'cap' }]);
    });
  });
});
