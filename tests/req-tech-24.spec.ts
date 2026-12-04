// REQ-TECH-24: every provider call's actual cost, whoever bears it, goes to a separate internal cost
// log; screening, failed attempts and reruns appear only there.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, logProviderCost, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech24')));
afterAll(async () => t?.drop());

describe('REQ-TECH-24 the internal cost log', () => {
  it('screening, a failed attempt and a charged attempt are all logged, each with who bore it; only the charged one is in the ledger', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const jobId = randomUUID();

    // Screening (REQ-PROD-53): before any reservation, ViralFarm's cost.
    await logProviderCost(t.pool, {
      jobId, stage: 'screen', attempt: 1, provider: 'stand-in-llm', unit: 'tokens', unitsUsed: 800, costMicros: 1_200, borneBy: 'viralfarm',
    });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0 });

    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId, stage: 'voice' });
    if (!r.granted) throw new Error('refused');
    // Attempt 1 fails.
    await logProviderCost(t.pool, {
      jobId, stage: 'voice', attempt: 1, operationKey: r.reservation.operationKey,
      provider: 'stand-in-tts', unit: 'characters', unitsUsed: 900, costMicros: usd(9), borneBy: 'viralfarm',
    });
    // Attempt 2 succeeds and is charged; settle writes its cost-log row in the same transaction.
    await settle(t.pool, {
      operationKey: r.reservation.operationKey, actualCostMicros: usd(9) + 5,
      costLog: { attempt: 2, provider: 'stand-in-tts', unit: 'characters', unitsUsed: 900 },
    });

    const log = await t.pool.query(
      `select stage, attempt, provider, unit, units_used::int as units, cost_micros::int as cost, borne_by
         from cost_log where job_id = $1 order by id`,
      [jobId],
    );
    expect(log.rows).toEqual([
      { stage: 'screen', attempt: 1, provider: 'stand-in-llm', unit: 'tokens', units: 800, cost: 1_200, borne_by: 'viralfarm' },
      { stage: 'voice', attempt: 1, provider: 'stand-in-tts', unit: 'characters', units: 900, cost: usd(9), borne_by: 'viralfarm' },
      { stage: 'voice', attempt: 2, provider: 'stand-in-tts', unit: 'characters', units: 900, cost: usd(9) + 5, borne_by: 'cap' },
    ]);
    const ledger = await t.pool.query(
      `select stage, credits::int, provider_cost_micros::int as cost from ledger_entries where job_id = $1`,
      [jobId],
    );
    expect(ledger.rows).toEqual([{ stage: 'voice', credits: 10, cost: usd(9) + 5 }]);
  });

  it('a settle that is not charged (its reservation already released) is logged as borne by ViralFarm', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    await t.pool.query(`update reservations set state = 'released', closed_at = now() where operation_key = $1`, [key]);
    await t.pool.query(`update cap_periods set reserved_credits = reserved_credits - 30 where cap_id = (select cap_id from reservations where operation_key = $1)`, [key]);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: usd(5), costLog: { provider: 'stand-in-llm', unit: 'tokens', unitsUsed: 10 } });
    expect(s.outcome).toBe('not_charged');
    const log = await t.pool.query(`select borne_by from cost_log where operation_key = $1`, [key]);
    expect(log.rows).toEqual([{ borne_by: 'viralfarm' }]);
    const n = await t.pool.query(`select count(*)::int as n from ledger_entries where operation_key = $1`, [key]);
    expect(n.rows[0].n).toBe(0);
  });

  it('the cost log refuses a negative cost or an unknown bearer', async () => {
    await expect(
      logProviderCost(t.pool, { provider: 'x', unit: 'tokens', unitsUsed: 1, costMicros: -1, borneBy: 'viralfarm' }),
    ).rejects.toThrow();
    await expect(
      t.pool.query(`insert into cost_log (provider, unit, units_used, cost_micros, borne_by) values ('x', 'tokens', 1, 1, 'creator')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('the cost log is append-only, even for the table owner', async () => {
    await logProviderCost(t.pool, { provider: 'x', unit: 'tokens', unitsUsed: 1, costMicros: 7, borneBy: 'viralfarm' });
    await expect(t.pool.query(`update cost_log set cost_micros = 0`)).rejects.toThrow(/refused/);
    await expect(t.pool.query(`delete from cost_log`)).rejects.toThrow(/refused/);
    await expect(t.pool.query(`truncate cost_log`)).rejects.toThrow(/refused/);
    const { rows } = await t.pool.query(`select count(*)::int as n from cost_log where cost_micros = 7`);
    expect(rows[0].n).toBe(1);
  });

  describe('a repeated settle and a second real run are told apart by the call identity (REQ-TECH-22 with REQ-TECH-24)', () => {
    async function settledOnce() {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
      const first = await settle(t.pool, { operationKey: key, actualCostMicros: usd(10), costLog: { attempt: 1, provider: 'llm', unit: 'tokens', unitsUsed: 5 } });
      const state = async () => ({
        ledger: (await t.pool.query(`select kind, credits::int, provider_cost_micros::int as cost from ledger_entries where operation_key = $1 order by id`, [key])).rows,
        reservation: (await t.pool.query(`select state, closed_at from reservations where operation_key = $1`, [key])).rows,
        spend: (await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual,
      });
      const log = async () =>
        (await t.pool.query(`select call_id, borne_by, cost_micros::int as cost from cost_log where operation_key = $1 order by id`, [key])).rows;
      return { key, first, state, log };
    }

    it('a settle with a call identity not logged before is a second run: its cost is logged as ViralFarm\'s, the ledger and reservation untouched', async () => {
      const { key, first, state, log } = await settledOnce();
      expect(first).toMatchObject({ outcome: 'settled', replay: false, costLogged: true });
      const before = await state();
      const second = await settle(t.pool, { operationKey: key, actualCostMicros: usd(12), costLog: { attempt: 2, provider: 'llm', unit: 'tokens', unitsUsed: 6 } });
      expect(second).toMatchObject({ outcome: 'settled', replay: true, chargedCredits: 10, costLogged: true });
      const third = await settle(t.pool, { operationKey: key, actualCostMicros: usd(13), costLog: { callId: 'request-xyz', provider: 'llm', unit: 'tokens', unitsUsed: 6 } });
      expect(third).toMatchObject({ replay: true, costLogged: true });
      expect(await state()).toEqual(before);
      expect(await log()).toEqual([
        { call_id: 'attempt:1', borne_by: 'cap', cost: usd(10) },
        { call_id: 'attempt:2', borne_by: 'viralfarm', cost: usd(12) },
        { call_id: 'request-xyz', borne_by: 'viralfarm', cost: usd(13) },
      ]);
    });

    it('the same identity again, or no identity at all, is the same report: nothing is written anywhere', async () => {
      const { key, state, log } = await settledOnce();
      await settle(t.pool, { operationKey: key, actualCostMicros: usd(12), costLog: { attempt: 2, provider: 'llm', unit: 'tokens', unitsUsed: 6 } });
      const before = { s: await state(), l: await log() };
      for (const costLog of [
        { attempt: 1, provider: 'llm', unit: 'tokens', unitsUsed: 5 },
        { attempt: 2, provider: 'llm', unit: 'tokens', unitsUsed: 6 },
        { provider: 'llm', unit: 'tokens', unitsUsed: 7 },
      ]) {
        const r = await settle(t.pool, { operationKey: key, actualCostMicros: usd(15), costLog });
        expect(r).toMatchObject({ replay: true, costLogged: false });
      }
      expect({ s: await state(), l: await log() }).toEqual(before);
    });

    it('a second run reported from ten connections at once is logged once', async () => {
      const { key, log } = await settledOnce();
      await allAtOnce(10, async (_i, ready) => {
        await ready;
        return settle(t.pool, { operationKey: key, actualCostMicros: usd(12), costLog: { attempt: 2, provider: 'llm', unit: 'tokens', unitsUsed: 6 } });
      });
      expect((await log()).map((r) => r.call_id)).toEqual(['attempt:1', 'attempt:2']);
    });
  });

  // Amended REQ-TECH-24 (phase-3 Verifier's F1): each row says how much of the cost was charged to a cap
  // and how much ViralFarm bore. A cost above its reservation is charged up to the reservation; the
  // excess is ViralFarm's (REQ-TECH-21).
  describe('how much was charged to a cap and how much ViralFarm bore', () => {
    const split = async (key: string) =>
      (await t.pool.query(
        `select call_id, borne_by, cost_micros::int as cost, charged_micros::int as charged, viralfarm_micros::int as vf
           from cost_log where operation_key = $1 order by id`,
        [key],
      )).rows;
    async function reserved(credits: number) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(credits), operationKey: key });
      return key;
    }

    it('within the reservation: all of it charged, none ViralFarm\'s', async () => {
      const key = await reserved(30);
      await settle(t.pool, { operationKey: key, actualCostMicros: usd(9) + 5, costLog: { attempt: 1, provider: 'llm', unit: 'tokens', unitsUsed: 1 } });
      expect(await split(key)).toEqual([{ call_id: 'attempt:1', borne_by: 'cap', cost: usd(9) + 5, charged: usd(9) + 5, vf: 0 }]);
    });

    it('above the reservation: charged up to the reservation, the excess ViralFarm\'s; the ledger agrees', async () => {
      const key = await reserved(50);
      const s = await settle(t.pool, { operationKey: key, actualCostMicros: usd(60) + 7, costLog: { attempt: 1, provider: 'llm', unit: 'tokens', unitsUsed: 1 } });
      expect(s).toMatchObject({ outcome: 'settled', chargedCredits: 50, excessCredits: 11 });
      expect(await split(key)).toEqual([{ call_id: 'attempt:1', borne_by: 'cap', cost: usd(60) + 7, charged: usd(50), vf: usd(10) + 7 }]);
      // A second real run on the settled key is ViralFarm's in full.
      await settle(t.pool, { operationKey: key, actualCostMicros: usd(3), costLog: { attempt: 2, provider: 'llm', unit: 'tokens', unitsUsed: 1 } });
      expect((await split(key))[1]).toEqual({ call_id: 'attempt:2', borne_by: 'viralfarm', cost: usd(3), charged: 0, vf: usd(3) });
    });

    it('logProviderCost: ViralFarm\'s rows charge nothing; a cap row may say how much was charged; the parts always add up', async () => {
      const key = 'op-' + randomUUID();
      await logProviderCost(t.pool, { operationKey: key, callId: 'a', provider: 'x', unit: 'u', unitsUsed: 1, costMicros: 70, borneBy: 'viralfarm' });
      await logProviderCost(t.pool, { operationKey: key, callId: 'b', provider: 'x', unit: 'u', unitsUsed: 1, costMicros: 70, borneBy: 'cap' });
      await logProviderCost(t.pool, { operationKey: key, callId: 'c', provider: 'x', unit: 'u', unitsUsed: 1, costMicros: 70, borneBy: 'cap', chargedMicros: 50 });
      expect((await split(key)).map((r) => [r.call_id, r.charged, r.vf])).toEqual([['a', 0, 70], ['b', 70, 0], ['c', 50, 20]]);
      for (const bad of [
        { borneBy: 'viralfarm' as const, chargedMicros: 1 },
        { borneBy: 'cap' as const, chargedMicros: 71 },
        { borneBy: 'cap' as const, chargedMicros: -1 },
        { borneBy: 'cap' as const, chargedMicros: 1.5 },
      ]) {
        await expect(logProviderCost(t.pool, { provider: 'x', unit: 'u', unitsUsed: 1, costMicros: 70, ...bad })).rejects.toThrow();
      }
    });

    it('the database refuses parts that do not add up or a charge on a row ViralFarm bore, for every connection', async () => {
      const bad = [
        `insert into cost_log (provider, unit, units_used, cost_micros, borne_by, charged_micros, viralfarm_micros) values ('x', 'u', 1, 10, 'cap', 6, 5)`,
        `insert into cost_log (provider, unit, units_used, cost_micros, borne_by, charged_micros, viralfarm_micros) values ('x', 'u', 1, 10, 'viralfarm', 4, 6)`,
        `insert into cost_log (provider, unit, units_used, cost_micros, borne_by, charged_micros, viralfarm_micros) values ('x', 'u', 1, 10, 'cap', 11, -1)`,
      ];
      for (const sql of bad) await expect(t.pool.query(sql), sql).rejects.toMatchObject({ code: '23514' });
      // A row written without the parts gets them from who bore it.
      const r = await t.pool.query(
        `insert into cost_log (provider, unit, units_used, cost_micros, borne_by) values ('x', 'u', 1, 10, 'cap') returning charged_micros::int as c, viralfarm_micros::int as v`,
      );
      expect(r.rows[0]).toEqual({ c: 10, v: 0 });
      await expect(t.pool.query(`update cost_log set charged_micros = 0, viralfarm_micros = cost_micros where borne_by = 'cap'`)).rejects.toThrow(/refused/);
    });
  });
});
