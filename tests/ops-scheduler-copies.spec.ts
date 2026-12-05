// tests/req-prod-58.spec.ts "two copies at once" failed now and then at its line "each copy wrote heartbeats under its own
// id": the charge was taken once (its money assertions passed), but one copy never ran charge_pending_model_calls. Two
// copies started together tick in step (each task on its own loop since R-36), so the copy that lost the task's lock
// lost it at every tick ('busy'), and never ran it. Now a 'busy' copy moves its next try by a random part of the
// interval (lib/ops/scheduler.ts, loop), so the copies drift apart and each runs the task in turn, one at a time.
// Also here: the pending charge is taken exactly once however many copies sweep at the same instant, many times.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance, chargePendingModelCalls, CreditsCharger, modelCall, purchaseCredits } from '../lib/credits';
import { createScheduler, poolNeeded, type RunOutcome, type ScheduledTask } from '../lib/ops';
import { createProject } from '../lib/projects';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';

let t: LedgerTestDb;
beforeAll(async () => { t = await createLedgerTestDb('vf_sched_copies', { poolSize: 40 }); }, 60_000);
afterAll(async () => { await t?.drop(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('scheduler copies started together', () => {
  it('each copy runs a task it shares (in turn, under the lock), in every one of 5 tries', async () => {
    for (let round = 0; round < 5; round++) {
      let running = 0;
      let overlap = false;
      const task = (): ScheduledTask => ({
        name: `shared_${round}`, intervalSeconds: 0.3,
        run: async () => { running++; if (running > 1) overlap = true; await sleep(60); running--; return { n: 1 }; },
      });
      const ac = new AbortController();
      const outcomes: RunOutcome[][] = [[], []];
      const pools = [0, 1].map(() => new pg.Pool({ connectionString: t.url, max: poolNeeded([task()]) + 1 }));
      const scheds = pools.map((p, i) => createScheduler(p, [task()], { signal: ac.signal, timeoutSeconds: 10, onOutcome: (o) => outcomes[i].push(o) }));
      const runs = scheds.map((s) => s.run());
      await sleep(3000);
      ac.abort();
      await Promise.all(runs);
      await Promise.all(pools.map((p) => p.end()));
      const ok = outcomes.map((os) => os.filter((o) => o.outcome === 'ok').length);
      expect(ok[0], `round ${round}: copy 0 ran`).toBeGreaterThan(0);
      expect(ok[1], `round ${round}: copy 1 ran`).toBeGreaterThan(0);
      expect(overlap).toBe(false);
      const ids = new Set((await t.pool.query(`select scheduler_id from ops_task_runs where task = $1 and ok`, [`shared_${round}`])).rows.map((r) => r.scheduler_id));
      for (const s of scheds) expect(ids.has(s.id)).toBe(true);
    }
  }, 60_000);

  it('a pending model charge is taken exactly once when 8 sweeps run at the same instant, 10 times over', async () => {
    const charger = new CreditsCharger(t.pool, { env: PROJECT_ENV });
    for (let round = 0; round < 10; round++) {
      const { creatorId } = await creatorWithCredits(t.pool, 100);
      const { projectId } = await createProject(t.pool, { creatorId });
      const before = await balance(t.pool, creatorId);
      const callId = randomUUID();
      await charger.openCall({ callId, creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
      await charger.abandonCall({ callId, reason: 'the deduction failed', measured: { costUsdMicros: 3000, usage: { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 } as never, providerRequestId: null, confirmed: true } });
      const results = await Promise.all(Array.from({ length: 8 }, () => chargePendingModelCalls(t.pool, { env: PROJECT_ENV }).catch((e) => ({ charged: [], failed: [{ error: String(e) }] }))));
      const charged = results.reduce((a, r) => a + r.charged.filter((c: { callId?: string }) => c.callId === callId).length, 0);
      expect(charged, `round ${round}`).toBe(1);
      expect((await modelCall(t.pool, callId))!.outcome).toBe('charged_late');
      expect(before - (await balance(t.pool, creatorId))).toBeGreaterThan(0);
      const entries = (await t.pool.query(`select count(*)::int as n from credit_entries where idempotency_key = $1`, [`model_call:${callId}`])).rows[0].n;
      expect(entries).toBe(1);
    }
    void purchaseCredits; void CREDIT;
  }, 120_000);
});
