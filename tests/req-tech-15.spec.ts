// REQ-TECH-15: each channel has exactly two cap records, manual and autopilot; every reservation and
// entry names exactly one; neither cap's remaining budget is computed from the other's entries.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech15')));
afterAll(async () => t?.drop());

describe('REQ-TECH-15 two cap records per channel', () => {
  it('a new channel gets exactly one manual and one autopilot cap, both at 0 credits', async () => {
    const { channelIds } = await makeCreator(t.pool);
    const { rows } = await t.pool.query(
      `select kind, cap_credits::int as credits from budget_caps where channel_id = $1 order by kind`,
      [channelIds[0]],
    );
    expect(rows).toEqual([
      { kind: 'autopilot', credits: 0 },
      { kind: 'manual', credits: 0 },
    ]);
  });

  it('a third cap record, an unknown kind or a negative cap is refused by the database', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool);
    const ins = (kind: string, credits = 0) =>
      t.pool.query(`insert into budget_caps (creator_id, channel_id, kind, cap_credits) values ($1, $2, $3, $4)`, [
        creatorId,
        channelIds[0],
        kind,
        credits,
      ]);
    await expect(ins('manual')).rejects.toMatchObject({ code: '23505' });
    await expect(ins('autopilot')).rejects.toMatchObject({ code: '23505' });
    await expect(ins('other')).rejects.toMatchObject({ code: '23514' });
    await expect(
      t.pool.query(`update budget_caps set cap_credits = -1 where channel_id = $1 and kind = 'manual'`, [channelIds[0]]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a reservation and its entry name one cap; the other cap is untouched', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100, autopilotCap: 50 });
    const ch = channelIds[0];
    const before = await getSpendVsCap(t.pool, { channelId: ch });

    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(40), operationKey: 'op-' + randomUUID() });
    expect(r.granted).toBe(true);
    const mid = await getSpendVsCap(t.pool, { channelId: ch });
    expect(mid.manual.reservedCredits).toBe(40);
    expect(mid.manual.remainingCredits).toBe(60);
    expect(mid.autopilot).toEqual(before.autopilot);

    if (!r.granted) throw new Error('unreachable');
    await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(30) });
    const after = await getSpendVsCap(t.pool, { channelId: ch });
    expect(after.manual.spentCredits).toBe(30);
    expect(after.manual.remainingCredits).toBe(70);
    expect(after.autopilot).toEqual(before.autopilot);

    const { rows } = await t.pool.query(
      `select c.kind from ledger_entries e join budget_caps c on c.id = e.cap_id where e.channel_id = $1
       union all
       select c.kind from reservations r join budget_caps c on c.id = r.cap_id where r.channel_id = $1`,
      [ch],
    );
    expect(rows.map((x) => x.kind)).toEqual(['manual', 'manual']);
  });

  it('autopilot at 0 refuses a reservation even when the manual cap has room, and vice versa', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const ch = channelIds[0];
    const a = await reserve(t.pool, { channelId: ch, capKind: 'autopilot', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
    expect(a.granted).toBe(false);

    const { channelIds: c2 } = await makeCreator(t.pool, { manualCap: 0, autopilotCap: 1000 });
    const m = await reserve(t.pool, { channelId: c2[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
    expect(m.granted).toBe(false);
    const ap = await reserve(t.pool, { channelId: c2[0], capKind: 'autopilot', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
    expect(ap.granted).toBe(true);
  });
});
