// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-PROD-42, REQ-TECH-27: month
// boundaries to the microsecond, with the session in many time zones, across daylight-saving changes.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, currentPeriod, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, getSpendVsCap } from '../lib/ledger';
import { periodOf } from '../lib/ledger/db';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('vmonths')));
afterAll(async () => t?.drop());

const ZONES = ['UTC', 'America/New_York', 'America/Los_Angeles', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Pacific/Pago_Pago',
  'Asia/Kolkata', 'Australia/Lord_Howe', 'Europe/London', 'America/Santiago', 'Asia/Kathmandu'];

// `at` is typed Date; a string keeps the microseconds a JS Date cannot hold. pg passes it through as text.
const ts = (s: string) => s as unknown as Date;

describe('verify: the budget month is the UTC calendar month, whatever the session', () => {
  it('the month SQL, at every month boundary of 2026-2027 to the microsecond, in 11 time zones', async () => {
    const wrong: string[] = [];
    for (const tz of ZONES) {
      const c = await t.connect({ timezone: tz });
      try {
        for (let y = 2026; y <= 2027; y++) {
          for (let m = 1; m <= 12; m++) {
            const start = `${y}-${String(m).padStart(2, '0')}-01`;
            const { rows } = await c.query(
              `select ${periodOf('$1')}::text as at_start, ${periodOf("($1::timestamptz - interval '1 microsecond')")}::text as just_before`,
              [`${start} 00:00:00.000000+00`],
            );
            const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
            if (rows[0].at_start !== start || rows[0].just_before !== prev) wrong.push(`${tz} ${start}: ${rows[0].at_start} / ${rows[0].just_before}`);
          }
        }
      } finally {
        await c.end();
      }
    }
    expect(wrong).toEqual([]);
  });

  it('across daylight-saving changes the month does not move', async () => {
    const cases: [string, string, string][] = [
      ['Europe/London', '2026-10-25 00:59:59.999999+00', '2026-10-01'], // clocks go back at 01:00 UTC
      ['Europe/London', '2026-10-25 01:00:00+00', '2026-10-01'],
      ['America/New_York', '2026-11-01 05:59:59.999999+00', '2026-11-01'], // 01:59 EDT on 1 Nov
      ['America/New_York', '2026-11-01 06:00:00+00', '2026-11-01'],
      ['America/New_York', '2026-10-31 23:59:59.999999+00', '2026-10-01'], // already 31 Oct 19:59 local, still October in UTC
      ['America/Santiago', '2026-09-06 03:59:59.999999+00', '2026-09-01'], // DST starts at local midnight
      ['Australia/Lord_Howe', '2026-04-04 14:59:59.999999+00', '2026-04-01'], // half-hour DST change
      ['Pacific/Auckland', '2026-03-31 23:59:59.999999+00', '2026-03-01'], // already 1 April 12:59 local
    ];
    for (const [tz, at, want] of cases) {
      const c = await t.connect({ timezone: tz });
      try {
        const { rows } = await c.query(`select ${periodOf('$1')}::text as p`, [at]);
        expect(`${tz} ${at} -> ${rows[0].p}`).toBe(`${tz} ${at} -> ${want}`);
      } finally {
        await c.end();
      }
    }
  });

  for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kolkata', 'America/New_York']) {
    it(`${tz}: reserve at the last microsecond of November, settle afterwards: November; December starts full`, async () => {
      const c = await t.connect({ timezone: tz });
      try {
        const { channelIds } = await makeCreator(c, { manualCap: 100 });
        const ch = channelIds[0];
        const key = 'op-' + randomUUID();
        await c.query('begin');
        const r = await reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(90), operationKey: key, at: ts('2026-11-30T23:59:59.999999Z') });
        await c.query('commit');
        if (!r.granted) throw new Error('refused');
        expect(r.reservation.periodStart).toBe('2026-11-01');

        // The first microsecond of December: a new month, the full cap, even with 90 still reserved in November.
        await c.query('begin');
        const dec = await reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(100), operationKey: 'op-' + randomUUID(), at: ts('2026-12-01T00:00:00.000000Z') });
        await c.query('commit');
        expect(dec.granted && dec.reservation.periodStart).toBe('2026-12-01');

        await c.query('begin');
        const s = await settle(c, { operationKey: key, actualCostMicros: usd(85) });
        await c.query('commit');
        expect(s.outcome === 'settled' && s.entry.periodStart).toBe('2026-11-01');
        const nov = await getSpendVsCap(c, { channelId: ch, at: ts('2026-11-30T23:59:59.999999Z') });
        expect(nov.manual).toMatchObject({ periodStart: '2026-11-01', spentCredits: 85, reservedCredits: 0, remainingCredits: 15 });
        const decS = await getSpendVsCap(c, { channelId: ch, at: ts('2026-12-01T00:00:00Z') });
        expect(decS.manual).toMatchObject({ periodStart: '2026-12-01', spentCredits: 0, reservedCredits: 100, remainingCredits: 0 });
      } finally {
        await c.end();
      }
    });
  }

  it("with no explicit instant, the database's now() gives the current UTC month in a session far from UTC", async () => {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const c = await t.connect({ timezone: tz });
      try {
        const { channelIds } = await makeCreator(c, { manualCap: 100 });
        await c.query('begin');
        const r = await reserve(c, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
        await c.query('commit');
        expect(r.granted && r.reservation.periodStart).toBe(currentPeriod());
        expect((await getSpendVsCap(c, { channelId: channelIds[0] })).manual.periodStart).toBe(currentPeriod());
      } finally {
        await c.end();
      }
    }
  });
});
