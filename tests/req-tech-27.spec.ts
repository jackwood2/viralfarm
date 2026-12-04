// REQ-TECH-27: a reservation counts in the budget period (calendar month, UTC) in which it was opened,
// and its settlement is recorded in that same period, even if it finishes after the month has turned.
// Runs with the session's TimeZone set away from UTC, to catch the date_trunc trap in
// docs/research/ledger-patterns.md, section 6.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, getSpendVsCap, sweepStaleReservations, LedgerError } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech27', { timezone: 'America/New_York' })));
afterAll(async () => t?.drop());

describe('REQ-TECH-27 the month a reservation is opened in', () => {
  it('the test session really is not in UTC', async () => {
    const { rows } = await t.pool.query('show timezone');
    expect(rows[0].TimeZone).toBe('America/New_York');
  });

  it('opened 23:59 UTC on the last day, settled after midnight: recorded in the earlier month; the new month starts full', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const key = 'op-' + randomUUID();
    const opened = new Date('2026-11-30T23:59:00Z');
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(80), operationKey: key, at: opened });
    if (!r.granted) throw new Error('refused');
    expect(r.reservation.periodStart).toBe('2026-11-01');

    // Settled now, which is after 2026-12-01 00:00 UTC.
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: usd(70) });
    if (s.outcome !== 'settled') throw new Error('not settled');
    expect(s.entry.periodStart).toBe('2026-11-01');
    expect(s.entry.createdAt.getTime()).toBeGreaterThan(new Date('2026-12-01T00:00:00Z').getTime());

    const nov = await getSpendVsCap(t.pool, { channelId: ch, at: new Date('2026-11-30T23:59:30Z') });
    expect(nov.manual).toMatchObject({ periodStart: '2026-11-01', spentCredits: 70, reservedCredits: 0, remainingCredits: 30 });
    const dec = await getSpendVsCap(t.pool, { channelId: ch, at: new Date('2026-12-01T00:01:00Z') });
    expect(dec.manual).toMatchObject({ periodStart: '2026-12-01', spentCredits: 0, reservedCredits: 0, remainingCredits: 100 });
  });

  it('an open reservation from the old month does not reduce the new month', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(90), operationKey: 'op-' + randomUUID(), at: new Date('2026-11-30T23:59:59Z') });
    const dec = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(100), operationKey: 'op-' + randomUUID(), at: new Date('2026-12-01T00:00:00Z') });
    expect(dec.granted && dec.reservation.periodStart).toBe('2026-12-01');
  });

  it('the period is the UTC month even where the local date differs (02:00 UTC on the 1st is still the 30th in New York)', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID(), at: new Date('2026-12-01T02:00:00Z') });
    expect(r.granted && r.reservation.periodStart).toBe('2026-12-01');
  });

  it('and the other way round, in a zone ahead of UTC', async () => {
    const c = await t.connect({ timezone: 'Pacific/Auckland' });
    try {
      const { channelIds } = await makeCreator(c, { manualCap: 100 });
      await c.query('begin');
      // 12:00 UTC on 30 November is already 1 December in Auckland.
      const r = await reserve(c, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID(), at: new Date('2026-11-30T12:00:00Z') });
      await c.query('commit');
      expect(r.granted && r.reservation.periodStart).toBe('2026-11-01');
      const s = await getSpendVsCap(c, { channelId: channelIds[0], at: new Date('2026-11-30T12:00:00Z') });
      expect(s.manual).toMatchObject({ periodStart: '2026-11-01', reservedCredits: 1 });
    } finally {
      await c.end();
    }
  });
});

describe('REQ-TECH-27 a production database dates reservations by its own clock only', () => {
  let prod: LedgerTestDb;
  beforeAll(async () => (prod = await createLedgerTestDb('tech27prod', { testClock: false })));
  afterAll(async () => prod?.drop());

  it('reserve with a caller-supplied instant is refused, so a reservation cannot be moved into another month', async () => {
    const { channelIds } = await makeCreator(prod.pool, { manualCap: 100 });
    for (const at of [new Date('2025-01-15T00:00:00Z'), new Date('2027-06-15T00:00:00Z'), new Date()]) {
      const err = await reserve(prod.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID(), at }).catch((e) => e);
      expect(err).toBeInstanceOf(LedgerError);
      expect(String(err)).toMatch(/tests only/);
    }
    const { rows } = await prod.pool.query(`select count(*)::int as n from reservations`);
    expect(rows[0].n).toBe(0);
    // Without `at` it works, in the database's current month.
    const r = await reserve(prod.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
    expect(r.granted && r.reservation.periodStart).toBe((await prod.pool.query(`select date_trunc('month', now() at time zone 'UTC')::date::text as p`)).rows[0].p);
  });

  it("the sweep's `now` is refused the same way", async () => {
    await expect(sweepStaleReservations(prod.pool, { now: new Date('2030-01-01T00:00:00Z') })).rejects.toThrow(/tests only/);
  });

  it('no session of any role can switch the clock on without the marker: not by a setting, a temporary table, or a schema it does not own', async () => {
    const { channelIds } = await makeCreator(prod.pool, { manualCap: 10 });
    const ch = channelIds[0];
    await reserve(prod.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: 'fill-' + randomUUID() }); // this month full
    const jan2025 = new Date('2025-01-15T00:00:00Z');
    const c = await prod.connect();
    const tryReserve = () =>
      reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: 'past-' + randomUUID(), at: jan2025 }).then(
        (r) => (r.granted ? `granted in ${r.reservation.periodStart}` : 'refused for budget'),
        (e: { code?: string }) => `refused: ${e.code}`,
      );
    try {
      // Every role, including the owner (the role this connection logs in as), with the old session setting.
      for (const role of ['anon', 'authenticated', 'service_role', null]) {
        await c.query('begin');
        if (role) await c.query(`set local role ${role}`);
        await c.query(`set local viralfarm.ledger_test_clock = 'on'`);
        expect(await tryReserve(), role ?? 'owner').toBe('refused: invalid');
        await expect(sweepStaleReservations(c, { now: new Date('2030-01-01T00:00:00Z') }), role ?? 'owner').rejects.toMatchObject({ code: 'invalid' });
        await c.query('rollback');
      }
      // The API roles cannot create the marker's schema at all.
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await expect(c.query(`create schema ledger_test_clock`), role).rejects.toMatchObject({ code: '42501' });
        await c.query('rollback');
      }
      // A temporary table of the same name is not the marker.
      await c.query('begin');
      await c.query(`create temp table enabled (x int)`);
      expect(await tryReserve()).toBe('refused: invalid');
      await c.query('rollback');
      // A role that may create schemas, but is not the database's owner, makes a look-alike marker: refused.
      await c.query('begin');
      await c.query(`grant create on database ${new URL(prod.url).pathname.slice(1)} to service_role`);
      await c.query(`set local role service_role`);
      await c.query(`create schema ledger_test_clock`);
      await c.query(`create table ledger_test_clock.enabled (why text)`);
      await c.query(`reset role`);
      expect(await tryReserve()).toBe('refused: invalid');
      await c.query('rollback');
      // The residual risk, shown: the owner itself can create the marker, and then the clock is on.
      await c.query('begin');
      await c.query(`create schema ledger_test_clock`);
      await c.query(`create table ledger_test_clock.enabled (why text)`);
      expect(await tryReserve()).toBe('granted in 2025-01-01'); // rolled back below
      await c.query('rollback');
    } finally {
      await c.end();
    }
    const { rows } = await prod.pool.query(`select count(*)::int as n from pg_namespace where nspname = 'ledger_test_clock'`);
    expect(rows[0].n).toBe(0);
  });
});
