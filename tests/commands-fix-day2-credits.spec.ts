// The command container's balance read (lib/commands' creditsBalanceCheck), the one the production factory gives the
// block clock (docs/verification/day2-2026-12-05.md section 3, fault 4): on lib/credits' real tables (local Postgres,
// a throwaway database). Charges already written count as paid; the balance is read before them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { purchaseCredits } from '../lib/credits';
import { creditsBalanceCheck, creditsBlockCharger, type CommandConfig } from '../lib/commands';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cmdfixd2')));
afterAll(async () => t?.drop());

/** Test values only: a block costs ViralFarm $0.001, at 500 micros a credit that is 2 credits. */
const CFG: CommandConfig = { image: 'fake', timeoutSeconds: 30, maxOutputBytes: 1000, idleSeconds: 60, blockSeconds: 10, usdMicrosPerSecond: 100, blockUsdMicros: 1000 };

describe('creditsBalanceCheck', () => {
  it('says whether the balance pays the waiting blocks; a block already written counts as paid', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 5 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const projectId = project();
    const charge = creditsBlockCharger({ db: t.pool, creatorId, projectId, config: CFG, env: env() });
    const check = creditsBalanceCheck({ db: t.pool, creatorId, env: env() });
    const b1 = await charge('box', 1);
    expect(b1).toEqual({ ok: true, microCredits: 2 * CREDIT });
    // 3 credits left: one more block of 2 is covered, two are not
    expect(await check('box', [2], 2 * CREDIT)).toBe(true);
    expect(await check('box', [2, 3], 2 * CREDIT)).toBe(false);
    // block 2 written meanwhile (1 credit left): waiting for 2 and 3, 2 is paid, 3 is not covered by 1 credit
    expect((await charge('box', 2)).ok).toBe(true);
    expect(await check('box', [2, 3], 2 * CREDIT)).toBe(false);
    expect(await check('box', [2], 2 * CREDIT)).toBe(true);
    // another container's keys are not this one's
    expect(await check('other', [2], 2 * CREDIT)).toBe(false);
  });
});
