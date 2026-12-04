// Verifier, phase 3 (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md): the health report, the job
// history and the scheduler (REQ-TECH-61, 62, 64), past what their own tests try.
//
// Tests named FAULT fail now; RISK tests pass and record behaviour the report discusses; the rest pass
// and close a gap mutation testing found in the Implementer's tests.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { opsTestConfig, VirtualClock } from './helpers/ops-db';
import { createJob, claimNextStage, finishStage, approveTimeline, type Claim } from '../lib/jobs';
import { reserve } from '../lib/ledger';
import { health, jobHistory, createScheduler, opsTasks } from '../lib/ops';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v3opswatch', { poolSize: 8 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 600, maxConcurrentJobs: 10 });
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: usd(credits) });

describe('verify3: health report (REQ-TECH-61)', () => {
  it('lists open reservations older than the threshold and not a younger one (mutant O5 survived the Implementer\'s test)', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 1000 });
    const old = `op:${randomUUID()}`;
    const young = `op:${randomUUID()}`;
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(3), operationKey: old, at: new Date(Date.now() - 7200_000) });
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(4), operationKey: young });
    const h = await health(t.pool, { config: opsTestConfig({ openReservationWarnSeconds: 3600 }), alertDeliveryConfigured: true });
    const ids = await t.pool.query(`select id::int as id, operation_key from reservations where operation_key = any($1)`, [[old, young]]);
    const idOf = Object.fromEntries(ids.rows.map((r) => [r.operation_key, r.id]));
    const listed = h.oldOpenReservations.reservations.map((r) => r.reservationId);
    expect(listed).toContain(idOf[old]);
    expect(listed).not.toContain(idOf[young]);
    expect(h.oldOpenReservations.count).toBe(listed.length);
  });
});

describe('verify3: job history (REQ-TECH-62)', () => {
  it('FAULT (low; the row\'s "every stage" read as including the approval): a manual job\'s history has no event for its approval, so nothing shows when the creator approved', async () => {
    const C = await makeCreator(t.pool, { manualCap: 10_000 });
    const job = await createJob(t.pool, { channelId: C.channelIds[0], projectId: randomUUID(), flow: 'manual', kind: 'first' });
    const claim = async () => (await claimNextStage(t.pool, { workerId: 'w', onlyJobId: job.id, worstCaseMicros: () => usd(20) }, config)) as Claim;
    for (let i = 0; i < 2; i++) {
      const c = await claim();
      await finishStage(t.pool, { jobId: job.id, fence: c.fence, token: c.token, stage: c.stage, resultRef: `r/${c.stage}`, cost: cost(2) });
    }
    expect((await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'approved.json', creatorId: C.creatorId })).ok).toBe(true);
    const c = await claim();
    expect(c.stage).toBe('scene_code');
    const h = await jobHistory(t.pool, job.id);
    const kinds = h.events.map((e) => `${e.kind}${'stage' in e && e.stage ? ' ' + e.stage : ''}`);
    console.log('[ops-verify] manual job history:', kinds.join(' | '));
    const approval = h.events.filter((e) => JSON.stringify(e).includes('approv'));
    expect(approval.length, 'an event for the approval stage').toBeGreaterThan(0);
  });
});

describe('verify3: scheduler (REQ-TECH-64)', () => {
  it('RISK, recorded as it is: with a pool of 3 connections, the three real tasks each hold one for their lock and then wait for another; nothing runs and nothing is recorded, even after the task timeout', async () => {
    const small = new pg.Pool({ connectionString: t.url, max: 3 });
    small.on('error', () => {});
    // The drop at the end kills these connections while they hang: keep that from being an unhandled error.
    small.on('connect', (c) => c.on('error', () => {}));
    const controller = new AbortController();
    const s = createScheduler(small, opsTasks(small, { ops: opsTestConfig(), jobs: config, webhookUrl: undefined }), {
      clock: new VirtualClock(new Date()),
      signal: controller.signal,
      timeoutSeconds: 1,
    });
    const tick = s.tick().then((r) => r.map((x) => x.outcome).join(','), (e) => `threw ${String(e)}`);
    const outcome = await Promise.race([tick, new Promise<string>((r) => setTimeout(() => r('still waiting after 6 s'), 6000))]);
    const runs = await t.pool.query(`select count(*)::int as n from ops_task_runs`);
    console.log('[ops-verify] scheduler on a 3-connection pool:', outcome, 'heartbeats:', runs.rows[0].n);
    expect(outcome).toBe('still waiting after 6 s');
    expect(runs.rows[0].n).toBe(0);
    controller.abort();
    // Leave the pool to the database drop (force), which ends its connections.
  });
});
