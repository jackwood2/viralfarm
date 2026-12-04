// Verifier, phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): lib/ops after commit 9c60f81 —
// alert delivery with set-aside alerts (REQ-TECH-63), the scheduler's pool check under hung tasks (REQ-TECH-64), the
// event logger lib/pipeline can adopt (REQ-TECH-65), and the cost split in the health report (REQ-TECH-61).
//
// Tests named FAULT fail now, for the reason in their title. The rest pass.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { opsTestConfig, startHookServer, VirtualClock, type HookServer } from './helpers/ops-db';
import { raiseAlert, reserve, settle } from '../lib/ledger';
import { deliverAlerts, health, createScheduler, opsTasks, createEventLog } from '../lib/ops';

let t: LedgerTestDb;
let hook: HookServer;
beforeAll(async () => {
  t = await createLedgerTestDb('v4opswatch', { poolSize: 10 });
  hook = await startHookServer();
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

/** Marks every alert delivered, so each test starts with none pending. */
beforeEach(async () => {
  hook.mode = { kind: 'accept' };
  hook.queue = [];
  hook.refuse = undefined;
  const pending = await t.pool.query(`select alert_id, attempts from ops_private.alert_delivery_state where delivered_at is null`);
  for (const { alert_id, attempts } of pending.rows) {
    await t.pool.query(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status) values ($1, $2, now(), true, 200)`, [alert_id, attempts + 1]);
  }
  hook.received.length = 0;
});

const JOB = '11111111-2222-4333-8444-555555555555';
const lastAlertId = async () => (await t.pool.query(`select max(id)::int as id from alerts`)).rows[0].id as number;
const delivered = async (id: number) => (await t.pool.query(`select delivered_at from ops_private.alert_delivery_state where alert_id = $1`, [id])).rows[0].delivered_at !== null;

describe('verify4: alert delivery with set-aside alerts (REQ-TECH-63)', () => {
  it('a set-aside alert that later succeeds is delivered; one never stops a run while it is in back-off; order is kept among the alerts not set aside', async () => {
    const cfg = opsTestConfig({ alertRetryBaseSeconds: 30, alertRetryMaxSeconds: 600, alertBlockingAttempts: 2 });
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const poison = await lastAlertId();
    hook.refuse = (b) => ((b as { alertId?: number })?.alertId === poison ? 400 : undefined);
    const t0 = Date.now();
    const at = (s: number) => new Date(t0 + s * 1000);
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(0) })).toMatchObject({ attempted: 1, failed: 1 });
    await raiseAlert(t.pool, { kind: 'sweep_error', jobId: JOB });
    const a2 = await lastAlertId();
    // inside the back-off, not yet set aside: the run stops at it and a2 waits
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(10) })).toMatchObject({ attempted: 0, waitingForBackoff: true });
    expect(await delivered(a2)).toBe(false);
    // second failure: set aside, a2 goes in the same run, after it
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(31) })).toMatchObject({ attempted: 2, failed: 1, delivered: 1 });
    const order = hook.received.map((r) => (r.body as { alertId: number }).alertId);
    expect(order).toEqual([poison, poison, a2]);
    // while it waits out its back-off it is passed over
    await raiseAlert(t.pool, { kind: 'reservation_max_age', jobId: JOB });
    const a3 = await lastAlertId();
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(40) })).toMatchObject({ attempted: 1, delivered: 1, passedOver: 1 });
    expect(await delivered(a3)).toBe(true);
    // the address takes it now: delivered, never given up
    hook.refuse = undefined;
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(31 + 61) })).toMatchObject({ delivered: 1, undelivered: 0 });
    expect(await delivered(poison)).toBe(true);
  });

  // REQ-TECH-63: "Every alert is delivered ... at least once". A run reads only the oldest ALERT_DELIVERY_BATCH undelivered
  // alerts (default 50) and passes over the set-aside ones in back-off. When that many alerts are set aside (an address
  // that refuses every alert of one kind, say), every run's batch is set-aside alerts only, and an alert behind them is
  // never tried: the blocking the fix removed for one alert comes back for a batch of them. Shown with the default
  // batch size, 50 refused alerts.
  it('FAULT (low): with ALERT_DELIVERY_BATCH alerts set aside at the head (default 50), an alert written after them is never delivered', async () => {
    const cfg = opsTestConfig({ alertRetryBaseSeconds: 30, alertRetryMaxSeconds: 600, alertBlockingAttempts: 1 });
    expect(cfg.alertDeliveryBatch).toBe(50);
    const refused = new Set<number>();
    for (let i = 0; i < cfg.alertDeliveryBatch; i++) {
      await raiseAlert(t.pool, { kind: 'actual_cost_over_reservation', jobId: JOB });
      refused.add(await lastAlertId());
    }
    hook.refuse = (b) => (refused.has((b as { alertId?: number })?.alertId ?? -1) ? 422 : undefined);
    const t0 = Date.now();
    await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: new Date(t0) });
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const good = await lastAlertId();
    // a day of runs, one a minute
    for (let m = 1; m <= 24 * 60; m += 1) {
      await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: new Date(t0 + m * 60_000) });
      if (await delivered(good)) break;
    }
    console.log('[ops-verify2] good alert behind 50 set-aside ones delivered within a day of runs:', await delivered(good));
    expect(await delivered(good), 'an alert behind a batch of set-aside alerts should still be delivered').toBe(true);
  }, 300_000);
});

describe('verify4: the scheduler at the pool size it asks for, with tasks that hang (REQ-TECH-64)', () => {
  it('two tasks hung on a locked table time out and are recorded; the third keeps running each tick; once the lock goes all three run again', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 8 });
    pool.on('error', () => {});
    const blocker = await t.connect();
    const controller = new AbortController();
    try {
      const clock = new VirtualClock(new Date());
      const ops = opsTestConfig();
      const s = createScheduler(pool, opsTasks(pool, { ops, jobs: jobsTestConfig(), webhookUrl: hook.url }), { clock, signal: controller.signal, timeoutSeconds: 1 });
      await blocker.query('begin');
      await blocker.query('lock table public.jobs in access exclusive mode');
      const first = await s.tick();
      const byTask = Object.fromEntries(first.map((o) => [o.task, o.outcome]));
      expect(byTask).toEqual({ expire_leases: 'timeout', sweep_stale_jobs: 'timeout', deliver_alerts: 'ok' });
      // a later tick: the hung ones are still in flight and not started again; delivery runs
      clock.advance(3600);
      const second = await s.tick();
      expect(second.map((o) => `${o.task}:${o.outcome}`)).toEqual(['deliver_alerts:ok']);
      const hb = await t.pool.query(`select task, ok from ops_task_runs where scheduler_id = $1 order by id`, [s.id]);
      expect(hb.rows.filter((r) => !r.ok).map((r) => r.task).sort()).toEqual(['expire_leases', 'sweep_stale_jobs']);
      await blocker.query('rollback');
      // the hung runs finish and give their connections back
      await new Promise((r) => setTimeout(r, 500));
      clock.advance(3600);
      const third = await s.tick();
      expect(third.map((o) => o.outcome).sort()).toEqual(['ok', 'ok', 'ok']);
    } finally {
      controller.abort();
      await blocker.query('rollback').catch(() => {});
      await blocker.end();
      await pool.end();
    }
  }, 60_000);
});

describe('verify4: createEventLog, the event logger for lib/pipeline (REQ-TECH-65)', () => {
  it('a failure event carrying a key, a provider reply and the idea writes none of them', () => {
    const lines: string[] = [];
    const key = 'sk-ant-api03-' + 'Q'.repeat(80);
    const log = createEventLog({ component: 'worker', write: (l) => lines.push(l), env: {} });
    const idea = 'a cat who sings opera on the moon';
    log({ level: 'error', component: 'worker', message: 'stage failed', job: '11111111-2222-4333-8444-555555555555', stage: 'screen', attempt: 1,
      error: `provider replied 401 {"error":"invalid x-api-key ${key}","echo":"${idea}"}`, reply: { text: idea }, idea });
    log({ level: 'error', component: 'worker', message: `provider replied 401 invalid x-api-key ${key}` });
    log({ level: 'error', component: 'worker', message: `provider said {"echo":"${idea}"}` });
    log({ level: 'warn', component: 'worker', message: 'stage failed', error: Object.assign(new Error(`${key} ${idea}`), { code: 'E_PROVIDER' }) });
    log({ level: 'nonsense' as 'info', component: 'not an identifier!', message: 'x', stage: idea, job: idea, attempt: -1 });
    const all = lines.join('\n');
    for (const leak of [key.slice(0, 30), 'QQQQQQQQQQ', idea, 'opera', 'invalid x-api-key']) expect(all, leak).not.toContain(leak);
    for (const l of lines) {
      const o = JSON.parse(l);
      expect(Object.keys(o)).toEqual(expect.arrayContaining(['time', 'level', 'component', 'message']));
      expect(['debug', 'info', 'warn', 'error']).toContain(o.level);
    }
    expect(JSON.parse(lines[3])).toMatchObject({ errorName: 'Error', errorCode: 'E_PROVIDER' });
  });
});

describe('verify4: the health report\'s cost split (REQ-TECH-61)', () => {
  it('a 60-credit call on a 50-credit reservation: 50 charged to caps, 10 borne by ViralFarm, in the health report and with a second run on the key', async () => {
    const before = (await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true })).providerCost;
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const key = `op:v4health:${Date.now()}`;
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(50), operationKey: key });
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(60), costLog: { provider: 'p', unit: 'u', unitsUsed: 1, callId: 'a' } });
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(7), costLog: { provider: 'p', unit: 'u', unitsUsed: 1, callId: 'b' } });
    const after = (await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true })).providerCost;
    const d = (k: keyof typeof after) => Number(after[k]) - Number(before[k]);
    console.log('[ops-verify2] health providerCost delta keys:', Object.keys(after));
    const capKey = Object.keys(after).find((k) => /cap/i.test(k)) as keyof typeof after;
    const vfKey = Object.keys(after).find((k) => /viral/i.test(k)) as keyof typeof after;
    expect(d(capKey)).toBe(usd(50));
    expect(d(vfKey)).toBe(usd(17));
  });
});
