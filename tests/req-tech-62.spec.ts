// REQ-TECH-62: a job history, from one call with a job's id, gives every stage, attempt, claim, cost,
// reservation, ledger entry and alert of that job in the order they happened, for the team only.
//
// RTM: a job with a failed attempt, a rerun and a refund returns every event in order; a creator's
// own role cannot call it.
//
// The job is driven through lib/jobs with no clock passed, so every row is dated by the database's own
// clock, as in production (a test clock would date some rows by the caller and others by the database,
// and their order would mean nothing).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { codeAs, opsTestConfig, startHookServer, type HookServer } from './helpers/ops-db';
import { createJob, claimNextStage, finishStage, failAttempt, type Claim } from '../lib/jobs';
import { jobHistory, deliverAlerts, type HistoryEvent } from '../lib/ops';

let t: LedgerTestDb;
let hook: HookServer;
const config = jobsTestConfig({ leaseSeconds: 600, maxConcurrentJobs: 10 });
let jobId: string;
let otherJobId: string;
let creatorUserId: string;

async function claim(id: string): Promise<Claim> {
  const c = await claimNextStage(t.pool, { workerId: `worker-${randomUUID().slice(0, 4)}`, onlyJobId: id, worstCaseMicros: () => usd(50) }, config);
  if (!c) throw new Error('nothing to claim');
  return c;
}
const cost = (credits: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 100, costMicros: usd(credits) });
const finish = (c: Claim, credits: number) =>
  finishStage(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, resultRef: `jobs/${c.jobId}/${c.stage}/${c.attempt}`, cost: cost(credits) });
const fail = (c: Claim, credits: number) =>
  failAttempt(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, error: `attempt ${c.attempt} broke`, cost: cost(credits) }, config);

beforeAll(async () => {
  t = await createLedgerTestDb('tech62', { poolSize: 6 });
  hook = await startHookServer();
  const { channelIds, userId } = await makeCreator(t.pool, { autopilotCap: 10_000 });
  creatorUserId = userId;
  const job = await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' });
  jobId = job.id;
  const other = await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' });
  otherJobId = other.id;

  await finish(await claim(jobId), 3); // screen, ViralFarm's cost
  await finish(await claim(otherJobId), 3); // another job's events, interleaved: never in this job's history
  await fail(await claim(jobId), 2); // timeline, attempt 1 fails
  await finish(await claim(jobId), 6); // timeline, attempt 2: the rerun, charged
  for (let i = 0; i < 3; i++) await fail(await claim(jobId), 1); // scene_code fails three times: the job fails, the timeline's charge is refunded
  const d = await deliverAlerts(t.pool, { webhookUrl: hook.url, config: opsTestConfig() });
  expect(d.delivered).toBe(1);
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

/** A short form of each event: what kind, at which stage and attempt, with its key fact. */
function brief(e: HistoryEvent): string {
  switch (e.kind) {
    case 'job_created': return 'job_created';
    case 'stage_started': return `stage_started ${e.stage}`;
    case 'stage_finished': return `stage_finished ${e.stage} #${e.attempt}`;
    case 'attempt_claimed': return `attempt_claimed ${e.stage} #${e.attempt}`;
    case 'attempt_ended': return `attempt_ended ${e.stage} #${e.attempt} ${e.outcome}`;
    case 'reservation_opened': return `reservation_opened ${e.stage} ${e.credits}`;
    case 'reservation_closed': return `reservation_closed ${e.stage} ${e.state}`;
    case 'cost': return `cost ${e.stage} #${e.attempt} ${e.borneBy} ${e.costMicros}`;
    case 'ledger_entry': return `ledger_entry ${e.entryKind} ${e.stage} ${e.credits}`;
    case 'job_ended': return `job_ended ${e.state} ${e.endCode}`;
    case 'alert': return `alert ${e.alertKind}`;
    case 'alert_delivery': return `alert_delivery #${e.attempt} ${e.ok}`;
  }
}

describe('REQ-TECH-62: the job history', () => {
  it('a job with a failed attempt, a rerun and a refund returns every event, in the order they happened', async () => {
    const h = await jobHistory(t.pool, jobId);
    expect(h.found).toBe(true);
    expect(h.events.map(brief)).toEqual([
      'job_created',
      // screen: claimed, finished (not charged: screening is ViralFarm's)
      'stage_started screen',
      'attempt_claimed screen #1',
      'cost screen #1 viralfarm 30000',
      'stage_finished screen #1',
      'attempt_ended screen #1 finished',
      // timeline, attempt 1: the reservation is opened with the first claim, the attempt fails
      'stage_started timeline',
      'reservation_opened timeline 50',
      'attempt_claimed timeline #1',
      'cost timeline #1 viralfarm 20000',
      'attempt_ended timeline #1 failed',
      // timeline, attempt 2: the rerun, on the same reservation, settled
      'attempt_claimed timeline #2',
      'cost timeline #2 cap 60000',
      'ledger_entry spend timeline 6',
      'stage_finished timeline #2',
      'attempt_ended timeline #2 finished',
      'reservation_closed timeline settled',
      // scene_code: three failed attempts
      'stage_started scene_code',
      'reservation_opened scene_code 50',
      'attempt_claimed scene_code #1',
      'cost scene_code #1 viralfarm 10000',
      'attempt_ended scene_code #1 failed',
      'attempt_claimed scene_code #2',
      'cost scene_code #2 viralfarm 10000',
      'attempt_ended scene_code #2 failed',
      'attempt_claimed scene_code #3',
      'cost scene_code #3 viralfarm 10000',
      'attempt_ended scene_code #3 failed',
      // the job fails: the timeline's charge is refunded, the open reservation released, the team alerted
      'ledger_entry release timeline -6',
      'reservation_closed scene_code released',
      'job_ended failed attempts_exhausted',
      'alert job_failed',
      'alert_delivery #1 true',
    ]);
    // In time order, never going back.
    for (let i = 1; i < h.events.length; i++) expect(h.events[i].at.getTime()).toBeGreaterThanOrEqual(h.events[i - 1].at.getTime());
  });

  it('each event carries its own fields, and they tie together', async () => {
    const h = await jobHistory(t.pool, jobId);
    const spend = h.events.find((e) => e.kind === 'ledger_entry' && e.entryKind === 'spend') as Extract<HistoryEvent, { kind: 'ledger_entry' }>;
    const release = h.events.find((e) => e.kind === 'ledger_entry' && e.entryKind === 'release') as Extract<HistoryEvent, { kind: 'ledger_entry' }>;
    expect(release.offsetsEntryId).toBe(spend.entryId);
    expect(release.providerCostMicros).toBe(-spend.providerCostMicros);
    const opened = h.events.find((e) => e.kind === 'reservation_opened' && e.stage === 'timeline') as Extract<HistoryEvent, { kind: 'reservation_opened' }>;
    expect(spend.reservationId).toBe(opened.reservationId);
    expect(opened.operationKey).toBe(`job:${jobId}:stage:timeline`);
    const claims = h.events.filter((e) => e.kind === 'attempt_claimed') as Extract<HistoryEvent, { kind: 'attempt_claimed' }>[];
    expect(claims.map((c) => c.fence)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const c of claims) expect(c.worker).toMatch(/^worker-/);
    const ended = h.events.filter((e) => e.kind === 'attempt_ended' && e.outcome === 'failed') as Extract<HistoryEvent, { kind: 'attempt_ended' }>[];
    expect(ended.map((e) => e.error)).toEqual(['attempt 1 broke', 'attempt 1 broke', 'attempt 2 broke', 'attempt 3 broke']);
    const alert = h.events.find((e) => e.kind === 'alert') as Extract<HistoryEvent, { kind: 'alert' }>;
    expect(alert.detail).toMatchObject({ stage: 'scene_code', code: 'attempts_exhausted', detail: 'attempt 3 broke', releasedReservations: 1, offsetEntries: 1 });
    const created = h.events[0] as Extract<HistoryEvent, { kind: 'job_created' }>;
    expect(created).toMatchObject({ flow: 'autopilot', jobKind: 'first', revisionOf: null });
    for (const e of h.events) expect(e.at).toBeInstanceOf(Date);
  });

  it('holds only this job\'s events; an unknown id has none', async () => {
    const mine = await jobHistory(t.pool, jobId);
    const raw = JSON.stringify(mine.events);
    expect(raw).not.toContain(otherJobId);
    const other = await jobHistory(t.pool, otherJobId);
    expect(other.events.map(brief)).toEqual([
      'job_created', 'stage_started screen', 'attempt_claimed screen #1', 'cost screen #1 viralfarm 30000',
      'stage_finished screen #1', 'attempt_ended screen #1 finished',
    ]);
    const none = await jobHistory(t.pool, randomUUID());
    expect(none).toMatchObject({ found: false, events: [] });
  });
});

describe('REQ-TECH-62: for the team only', () => {
  for (const setup of ['plain', 'legacy', 'current'] as const) {
    it(`[${setup}] a creator's own role, anon and service_role cannot call it, nor read what it reads`, async () => {
      const db = setup === 'plain' ? t : await createLedgerTestDb(`tech62${setup}`, { supabaseDefaults: setup, poolSize: 2 });
      try {
        let userId = creatorUserId;
        let id = jobId;
        if (setup !== 'plain') {
          const c = await makeCreator(db.pool, { autopilotCap: 100 });
          userId = c.userId;
          id = (await createJob(db.pool, { channelId: c.channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' })).id;
        }
        // The creator owns this job, and can read the job row itself (REQ-TECH-45's own design)...
        expect(await codeAs(db, 'authenticated', `select id from public.jobs where id = $1`, [id], userId)).toBe('ok');
        // ...but not its history.
        for (const role of ['authenticated', 'anon', 'service_role'] as const) {
          expect(await codeAs(db, role, `select * from ops_private.job_history($1::uuid)`, [id], userId), `${role} calls job_history`).toBe('42501');
        }
        for (const sql of [
          'select * from public.job_attempts', 'select * from public.cost_log', 'select * from public.alerts',
          'select * from public.alert_delivery_attempts', 'select * from public.ops_task_runs', 'select * from ops_private.alert_delivery_state',
        ]) {
          expect(await codeAs(db, 'authenticated', sql, [], userId), sql).toBe('42501');
          expect(await codeAs(db, 'anon', sql), sql).toBe('42501');
        }
        // Every function and the schema they live in: no API role may use them; none runs with its owner's rights.
        const fns = await db.pool.query(
          `select p.proname, p.prosecdef,
                  has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                    or has_function_privilege('service_role', p.oid, 'EXECUTE') as exec
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ops_private'`,
        );
        expect(fns.rows.map((r) => r.proname).sort()).toEqual(['alert_delivery_attempts_guard_insert', 'job_history', 'refuse_rewrite']);
        expect(fns.rows.filter((r) => r.prosecdef || r.exec)).toEqual([]);
        for (const role of ['anon', 'authenticated', 'service_role']) {
          const u = await db.pool.query(`select has_schema_privilege($1, 'ops_private', 'USAGE') as u, has_schema_privilege($1, 'ops_private', 'CREATE') as c`, [role]);
          expect(u.rows[0], role).toEqual({ u: false, c: false });
          for (const seq of ['public.ops_task_runs_id_seq', 'public.alert_delivery_attempts_id_seq']) {
            for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
              const s = await db.pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, seq, priv]);
              expect(s.rows[0].ok, `${role} ${priv} ${seq}`).toBe(false);
            }
          }
        }
        // The two tables: nothing for anon or authenticated; service_role reads and appends only.
        for (const table of ['public.ops_task_runs', 'public.alert_delivery_attempts']) {
          for (const role of ['anon', 'authenticated', 'service_role']) {
            for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
              const r = await db.pool.query(`select has_table_privilege($1, $2, $3) as ok`, [role, table, priv]);
              const allowed = role === 'service_role' && (priv === 'SELECT' || priv === 'INSERT');
              expect(r.rows[0].ok, `${role} ${priv} ${table}`).toBe(allowed);
            }
          }
        }
      } finally {
        if (setup !== 'plain') await db.drop();
      }
    });
  }
});
