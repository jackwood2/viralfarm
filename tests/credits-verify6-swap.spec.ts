// Verifier, day-2 pass (2026-12-05, docs/verification/day2-2026-12-05.md, slice A): lib/credits swapVoiceCharge, 3ec0430's
// fix of V5-1 (a process that died between the voice reconcile's two writes left one take charged twice, unraised).
//
// Attacked: the database session killed (pg_terminate_backend, as a dying process or a dropped connection would leave
// it) at every query the swap makes, and once more after its commit; two swaps of one entry at once; the balance that
// does not cover the billed charge. Postgres only (the shared test server, a database of its own).
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { balance, chargeUpfront, purchaseCredits, swapVoiceCharge } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v6swap')));
afterAll(async () => t?.drop());

async function charged(credits: number, cost = 3_000) {
  const { creatorId } = await newCreator(t.pool);
  await purchaseCredits(t.pool, { creatorId, microCredits: credits * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
  const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: cost, idempotencyKey: key('voice') }, { env: env() });
  if (!r.ok) throw new Error('refused');
  return { creatorId, first: r.entry };
}
const voiceEntries = async (creatorId: string) =>
  (await t.pool.query(`select kind, idempotency_key as k from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId])).rows as { kind: string; k: string }[];

/** A client whose session is killed from outside just before its `n`-th query (1-based); the query then fails. */
async function dyingClient(n: number): Promise<{ client: pg.Client; calls: () => number }> {
  const client = await t.connect();
  client.on('error', () => {});
  const pid = (await client.query('select pg_backend_pid() as pid')).rows[0].pid;
  let count = 0;
  const real = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
  (client as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = async (...a: unknown[]) => {
    count++;
    if (count === n) await t.pool.query('select pg_terminate_backend($1)', [pid]);
    return real(...a);
  };
  return { client, calls: () => count };
}

describe('V5-1 after 3ec0430: the swap killed at every point', () => {
  it('the session killed before each of the swap\'s queries (and once after its commit): either both entries (billed charge and the return) or neither; the balance is the first charge alone or the billed price alone, never both', async () => {
    // how many queries one swap makes
    const probe = await charged(100);
    const p = await dyingClient(Number.MAX_SAFE_INTEGER);
    await swapVoiceCharge(p.client, { entryId: probe.first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    const total = p.calls();
    await p.client.end();
    expect(total).toBeGreaterThan(4);
    const outcomes: string[] = [];
    for (let n = 1; n <= total + 1; n++) {
      const { creatorId, first } = await charged(100);
      const d = await dyingClient(n);
      let threw = false;
      try { await swapVoiceCharge(d.client, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() }); } catch { threw = true; }
      await d.client.end().catch(() => {});
      const es = await voiceEntries(creatorId);
      const billed = es.some((e) => e.k === `voice_billed:${first.id}`);
      const returned = es.some((e) => e.k === `voice_return:${first.id}`);
      const bal = await balance(t.pool, creatorId);
      outcomes.push(`${n}:${threw ? 'threw' : 'ok'}:${billed ? 'B' : '-'}${returned ? 'R' : '-'}:${bal / CREDIT}`);
      expect(billed, `killed before query ${n}`).toBe(returned);
      expect([94 * CREDIT, 98 * CREDIT], `killed before query ${n}`).toContain(bal);
      // what the voice tool would do on a later look: the same swap again settles it exactly once
      const again = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
      expect(again.ok).toBe(true);
      expect(await balance(t.pool, creatorId)).toBe(98 * CREDIT);
    }
    console.log('swap killed before query n:', outcomes.join(' '));
  }, 120_000);

  it('two swaps of one entry at once, same billed cost: one pair of entries, the balance the billed price', async () => {
    const { creatorId, first } = await charged(100);
    const rs = await Promise.all([1, 2, 3, 4].map(() => swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() })));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect((await voiceEntries(creatorId)).length).toBe(3);
    expect(await balance(t.pool, creatorId)).toBe(98 * CREDIT);
  });

  it('RISK (still open from the last report): billed LESS than charged while the balance cannot also hold the billed charge: the swap charges first and returns second, so it is refused and the creator stays charged the higher estimate (voice_overcharged is raised by lib/voice); returning first, in the same one transaction, would always succeed', async () => {
    const { creatorId, first } = await charged(6, 3_000); // the first charge (6 credits) takes the whole balance
    const r = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    expect(r.ok).toBe(false);
    expect(await balance(t.pool, creatorId)).toBe(0); // 6 credits paid for a take billed at 2
  });
});
