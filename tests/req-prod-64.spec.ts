// REQ-PROD-64 (the refund part only): the team can give credits back by hand; a refund is its own
// entry on the creator's balance, recording who gave it and why.
// RTM: a refund by the team is one entry with who and why and raises the balance. (The automatic crash
// report, the row's second half, is not built here and not tested here.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, refund } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cprod64')));
afterAll(async () => t?.drop());

describe('REQ-PROD-64 a refund by the team', () => {
  it('is one entry, recording who gave it and why, and raises the balance by its amount', async () => {
    const { creatorId } = await newCreator(t.pool);
    const p = project();
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 5_000, idempotencyKey: key() }, { env: env() });
    const before = await balance(t.pool, creatorId);
    const n = await entryCount(t.pool, creatorId);

    const r = await refund(t.pool, { creatorId, projectId: p, microCredits: 10 * CREDIT, givenBy: 'team:yesh', reason: 'worker crashed mid-render', idempotencyKey: key() });
    expect(r.duplicate).toBe(false);
    expect(await entryCount(t.pool, creatorId)).toBe(n + 1);
    expect(await balance(t.pool, creatorId)).toBe(before + 10 * CREDIT);

    const { rows } = await t.pool.query(`select * from credit_entries where id = $1`, [r.entry.id]);
    expect(rows[0]).toMatchObject({ kind: 'refund', creator_id: creatorId, project_id: p, refund_by: 'team:yesh', refund_reason: 'worker crashed mid-render' });
    expect(Number(rows[0].micro_credits)).toBe(10 * CREDIT);
    expect(r.entry).toMatchObject({ kind: 'refund', refundBy: 'team:yesh', refundReason: 'worker crashed mid-render', microCredits: 10 * CREDIT });
  });

  it('may be given for no project (a goodwill credit)', async () => {
    const { creatorId } = await newCreator(t.pool);
    const r = await refund(t.pool, { creatorId, microCredits: 1, givenBy: 'team:jack', reason: 'goodwill', idempotencyKey: key() });
    expect(r.entry.projectId).toBeNull();
    expect(await balance(t.pool, creatorId)).toBe(1);
  });

  it('without who or why, or for nothing, it is refused by the code; the database refuses a refund entry without who and why', async () => {
    const { creatorId } = await newCreator(t.pool);
    const base = { creatorId, microCredits: CREDIT, givenBy: 'team:yesh', reason: 'x', idempotencyKey: key() };
    await expect(refund(t.pool, { ...base, givenBy: '' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(refund(t.pool, { ...base, reason: '  ' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(refund(t.pool, { ...base, microCredits: 0 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(refund(t.pool, { ...base, microCredits: -5 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      t.pool.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key) values ($1, 'refund', 1000000, $2)`, [creatorId, key()]),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });

  it('given twice with the same key, it is one refund', async () => {
    const { creatorId } = await newCreator(t.pool);
    const input = { creatorId, microCredits: 2 * CREDIT, givenBy: 'team:yesh', reason: 'double charge', idempotencyKey: key() };
    const a = await refund(t.pool, input);
    const b = await refund(t.pool, input);
    expect(b.duplicate).toBe(true);
    expect(b.entry.id).toBe(a.entry.id);
    expect(await balance(t.pool, creatorId)).toBe(2 * CREDIT);
  });
});
