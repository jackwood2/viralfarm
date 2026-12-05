// REQ-TECH-63: every alert is delivered to the address in ALERT_WEBHOOK_URL, at least once; a delivery
// that fails is tried again; an alert is marked delivered only after the address accepted it. With no
// address set, alerts stay undelivered and the health report says so.
//
// RTM: an alert reaches a local test address once; an address that fails twice then accepts receives
// it and only then is it marked delivered; with no address the alert stays undelivered and the health
// report shows it. Also here: order, back-off, a slow address, a redirect (not followed), what the body
// carries and what it never carries, the table's own guards, two runs at once, and that a creator's
// session cannot read the delivery state (under both of Supabase's default-privilege set-ups).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { opsTestConfig, startHookServer, codeAs, type HookServer } from './helpers/ops-db';
import { raiseAlert } from '../lib/ledger';
import { deliverAlerts, health, backoffSeconds } from '../lib/ops';
import { makeCreator } from './helpers/ledger-db';

let t: LedgerTestDb;
let hook: HookServer;
const config = opsTestConfig({ alertRetryBaseSeconds: 30, alertRetryMaxSeconds: 600 });

beforeAll(async () => {
  t = await createLedgerTestDb('tech63', { poolSize: 8 });
  hook = await startHookServer();
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

/** Every alert is delivered or recorded as such before each test, so tests do not see each other's. */
beforeEach(async () => {
  hook.mode = { kind: 'accept' };
  hook.queue = [];
  hook.refuse = undefined;
  const pending = await t.pool.query(`select alert_id from ops_private.alert_delivery_state where delivered_at is null`);
  for (const { alert_id } of pending.rows) {
    const n = await t.pool.query(`select count(*)::int as n from alert_delivery_attempts where alert_id = $1`, [alert_id]);
    await t.pool.query(
      `insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status) values ($1, $2, now(), true, 200)`,
      [alert_id, n.rows[0].n + 1],
    );
  }
  hook.received.length = 0;
});

const JOB = '11111111-2222-4333-8444-555555555555';
const PLANTED = {
  // What lib/jobs puts in a job_failed alert's detail: the worker's raw error text.
  detail: 'worker crashed: postgres://svc:hunter2-planted@db.example/x while making "a cat who sings opera on the moon"',
  message: 'provider said: {"error":"sk-ant-api03-PLANTEDPLANTEDPLANTEDPLANTED"}',
  stage: 'voice',
  code: 'attempts_exhausted',
};

async function state(alertId: number) {
  const r = await t.pool.query(`select delivered_at, attempts, last_error, last_http_status from ops_private.alert_delivery_state where alert_id = $1`, [alertId]);
  return r.rows[0];
}
async function lastAlertId(): Promise<number> {
  const r = await t.pool.query(`select max(id)::int as id from alerts`);
  return r.rows[0].id;
}

describe('REQ-TECH-63: alert delivery', () => {
  it('an alert reaches a local test address once, with a body safe for a chat service', async () => {
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB, detail: PLANTED });
    const id = await lastAlertId();
    const r1 = await deliverAlerts(t.pool, { webhookUrl: hook.url, config });
    expect(r1).toMatchObject({ configured: true, busy: false, attempted: 1, delivered: 1, failed: 0, undelivered: 0 });
    expect(hook.received).toHaveLength(1);
    const body = hook.received[0].body as Record<string, unknown>;
    expect(hook.received[0].method).toBe('POST');
    // creatorId, projectId, cost and fields added for R-37 (ids, numbers and flags only; tests/ops-alert-text.spec.ts).
    expect(Object.keys(body).sort()).toEqual(['alertId', 'code', 'cost', 'createdAt', 'creatorId', 'fields', 'jobId', 'kind', 'message', 'projectId', 'source', 'stage', 'text']);
    expect(body).toMatchObject({ source: 'viralfarm', alertId: id, kind: 'job_failed', jobId: JOB, stage: 'voice', code: 'attempts_exhausted' });
    expect(typeof body.text).toBe('string');
    expect(body.text).toContain(JOB);
    // Nothing from the alert's detail but the two known values and its numbers, flags and ids (text withheld).
    for (const leak of ['hunter2', 'postgres://', 'cat who sings', 'sk-ant', 'provider said', 'worker crashed']) {
      expect(hook.received[0].raw).not.toContain(leak);
    }
    expect(await state(id)).toMatchObject({ attempts: 1, last_http_status: 200, last_error: null });
    expect((await state(id)).delivered_at).not.toBeNull();

    // Delivered once: a later run sends nothing.
    const r2 = await deliverAlerts(t.pool, { webhookUrl: hook.url, config });
    expect(r2).toMatchObject({ attempted: 0, delivered: 0, undelivered: 0 });
    expect(hook.received).toHaveLength(1);
  });

  it('an address that fails twice then accepts receives it three times, and only then is it marked delivered', async () => {
    await raiseAlert(t.pool, { kind: 'sweep_error', jobId: JOB, detail: { message: 'x' } });
    const id = await lastAlertId();
    hook.queue = [{ kind: 'fail', status: 503 }, { kind: 'fail', status: 500 }];
    const t0 = new Date();
    const at = (s: number) => new Date(t0.getTime() + s * 1000);

    const a = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: at(0) });
    expect(a).toMatchObject({ attempted: 1, delivered: 0, failed: 1, undelivered: 1 });
    expect(await state(id)).toMatchObject({ delivered_at: null, attempts: 1, last_error: 'http_503', last_http_status: 503 });
    expect((await health(t.pool, { config, alertDeliveryConfigured: true, now: at(1) })).alerts).toMatchObject({ undelivered: 1, failingDelivery: 1 });

    // Within the back-off (30 s after the first failure): not tried.
    const b = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: at(29) });
    expect(b).toMatchObject({ attempted: 0, waitingForBackoff: true, undelivered: 1 });
    expect(hook.received).toHaveLength(1);

    const c = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: at(31) });
    expect(c).toMatchObject({ attempted: 1, failed: 1, undelivered: 1 });
    expect(await state(id)).toMatchObject({ delivered_at: null, attempts: 2, last_error: 'http_500' });

    // The second failure doubles the wait: 60 s after it.
    expect(backoffSeconds(2, config)).toBe(60);
    const d = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: at(31 + 59) });
    expect(d).toMatchObject({ attempted: 0, waitingForBackoff: true });
    const e = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: at(31 + 61) });
    expect(e).toMatchObject({ attempted: 1, delivered: 1, undelivered: 0 });
    expect(await state(id)).toMatchObject({ attempts: 3, last_error: null, last_http_status: 200 });
    expect((await state(id)).delivered_at.getTime()).toBe(at(92).getTime());
    expect(hook.received.map((r) => r.mode)).toEqual(['fail', 'fail', 'accept']);
    for (const r of hook.received) expect((r.body as { alertId: number }).alertId).toBe(id);

    // The failing replies' text is stored nowhere.
    const rows = await t.pool.query(`select * from alert_delivery_attempts where alert_id = $1`, [id]);
    expect(JSON.stringify(rows.rows)).not.toContain('sk-ant');
    expect(rows.rows.map((r) => r.error)).toEqual(['http_503', 'http_500', null]);
  });

  it('alerts go out oldest first; a failure stops the run so no later alert overtakes it', async () => {
    for (const k of ['job_failed', 'reservation_max_age', 'sweep_error']) await raiseAlert(t.pool, { kind: k, jobId: JOB });
    const last = await lastAlertId();
    const ids = [last - 2, last - 1, last];
    hook.queue = [{ kind: 'accept' }, { kind: 'fail' }];
    const t0 = new Date();
    const r1 = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: t0 });
    expect(r1).toMatchObject({ attempted: 2, delivered: 1, failed: 1, undelivered: 2 });
    expect((await state(ids[2])).attempts).toBe(0);
    const r2 = await deliverAlerts(t.pool, { webhookUrl: hook.url, config, now: new Date(t0.getTime() + 31_000) });
    expect(r2).toMatchObject({ attempted: 2, delivered: 2, undelivered: 0 });
    expect(hook.received.map((r) => (r.body as { alertId: number }).alertId)).toEqual([ids[0], ids[1], ids[1], ids[2]]);
  });

  // The phase-3 Verifier's recorded risk: one alert the address always refuses held back every later
  // alert for ever. Now an alert holds back the ones after it only until it has failed
  // ALERT_BLOCKING_ATTEMPTS times; then it is set aside (still tried on its own back-off) and the rest go.
  it('an alert the address always refuses holds the later ones back only for its first ALERT_BLOCKING_ATTEMPTS failures', async () => {
    const cfg = opsTestConfig({ alertRetryBaseSeconds: 30, alertRetryMaxSeconds: 600, alertBlockingAttempts: 3 });
    expect(opsTestConfig().alertBlockingAttempts).toBeGreaterThanOrEqual(1);
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const poison = await lastAlertId();
    await raiseAlert(t.pool, { kind: 'sweep_error', jobId: JOB });
    const later = await lastAlertId();
    hook.refuse = (b) => ((b as { alertId?: number })?.alertId === poison ? 400 : undefined);
    const t0 = new Date();
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    // Failures 1 and 2 stop their runs: the later alert waits behind it, in order.
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(0) })).toMatchObject({ attempted: 1, failed: 1, delivered: 0 });
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(31) })).toMatchObject({ attempted: 1, failed: 1, delivered: 0 });
    expect((await state(later)).attempts).toBe(0);
    // Its third failure sets it aside: the later alert goes out in the same run.
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(31 + 61) })).toMatchObject({ attempted: 2, failed: 1, delivered: 1, undelivered: 1 });
    expect((await state(later)).delivered_at).not.toBeNull();
    // From now on it waits out its back-off without holding anything back, and is still tried.
    await raiseAlert(t.pool, { kind: 'reservation_max_age', jobId: JOB });
    const third = await lastAlertId();
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(100) })).toMatchObject({ attempted: 1, delivered: 1, undelivered: 1 });
    expect((await state(third)).delivered_at).not.toBeNull();
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(92 + 121) })).toMatchObject({ attempted: 1, failed: 1 });
    expect(await state(poison)).toMatchObject({ delivered_at: null, attempts: 4, last_error: 'http_400' });
    // The health report still shows it as the oldest undelivered alert, with its attempts.
    expect((await health(t.pool, { config: cfg, alertDeliveryConfigured: true, now: at(214) })).alerts.oldestUndelivered).toMatchObject({ alertId: poison, attempts: 4 });
    // Once the address takes it, it is delivered like any other.
    hook.refuse = undefined;
    expect(await deliverAlerts(t.pool, { webhookUrl: hook.url, config: cfg, now: at(92 + 121 + 241) })).toMatchObject({ delivered: 1, undelivered: 0 });
  });

  it('with no address the alert stays undelivered, nothing is recorded, and the health report says so', async () => {
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const id = await lastAlertId();
    const r = await deliverAlerts(t.pool, { webhookUrl: undefined, config });
    expect(r).toMatchObject({ configured: false, attempted: 0, delivered: 0, undelivered: 1 });
    expect(hook.received).toHaveLength(0);
    expect(await state(id)).toMatchObject({ delivered_at: null, attempts: 0 });
    // The address comes from the config (ALERT_WEBHOOK_URL); here it is unset.
    const h = await health(t.pool, { config: opsTestConfig({ alertWebhookUrl: undefined }) });
    expect(h.alerts).toMatchObject({ deliveryConfigured: false, undelivered: 1, failingDelivery: 0 });
    expect(h.alerts.oldestUndelivered).toMatchObject({ alertId: id, kind: 'job_failed', attempts: 0 });
    expect(h.flags).toEqual(expect.arrayContaining(['alert_delivery_not_configured', 'alerts_undelivered']));
  });

  it('a slow address is a failed delivery (timeout), tried again later', async () => {
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const id = await lastAlertId();
    hook.queue = [{ kind: 'slow', ms: 1500 }];
    const quick = opsTestConfig({ alertDeliveryTimeoutMs: 200 });
    const t0 = new Date();
    const r = await deliverAlerts(t.pool, { webhookUrl: hook.url, config: quick, now: t0 });
    expect(r).toMatchObject({ attempted: 1, failed: 1, undelivered: 1 });
    expect(await state(id)).toMatchObject({ delivered_at: null, last_error: 'timeout', last_http_status: null });
    const r2 = await deliverAlerts(t.pool, { webhookUrl: hook.url, config: quick, now: new Date(t0.getTime() + 31_000) });
    expect(r2).toMatchObject({ delivered: 1, undelivered: 0 });
  });

  it('a redirect is not followed and is not a delivery', async () => {
    const other = await startHookServer({ kind: 'accept' });
    try {
      await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
      const id = await lastAlertId();
      hook.queue = [{ kind: 'redirect', to: other.url, status: 307 }];
      const r = await deliverAlerts(t.pool, { webhookUrl: hook.url, config });
      expect(r).toMatchObject({ attempted: 1, delivered: 0, failed: 1 });
      expect(other.received).toHaveLength(0);
      expect(await state(id)).toMatchObject({ delivered_at: null, last_error: 'redirect_307', last_http_status: 307 });
    } finally {
      await other.close();
    }
  });

  it('an address that refuses connections is a failed delivery (network)', async () => {
    const gone = await startHookServer();
    const url = gone.url;
    await gone.close();
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const id = await lastAlertId();
    const r = await deliverAlerts(t.pool, { webhookUrl: url, config });
    expect(r).toMatchObject({ attempted: 1, failed: 1 });
    expect(await state(id)).toMatchObject({ delivered_at: null, last_error: 'network' });
  });

  it('two runs at the same moment post each alert once: the second finds the lock taken', async () => {
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    hook.queue = [{ kind: 'slow', ms: 400 }];
    const [a, b] = await Promise.all([
      deliverAlerts(t.pool, { webhookUrl: hook.url, config }),
      new Promise((r) => setTimeout(r, 100)).then(() => deliverAlerts(t.pool, { webhookUrl: hook.url, config })),
    ]);
    expect([a.busy, b.busy].sort()).toEqual([false, true]);
    expect(hook.received).toHaveLength(1);
    expect(a.delivered + b.delivered).toBe(1);
  });

  it('the database keeps the delivery record honest, for every connection, the owner included', async () => {
    await raiseAlert(t.pool, { kind: 'job_failed', jobId: JOB });
    const id = await lastAlertId();
    const code = async (sql: string, p: unknown[] = []) => t.pool.query(sql, p).then(() => 'ok', (e) => e.code);
    // A success needs a 2xx status and no error code; a failure needs a code.
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status) values ($1, 1, now(), true, 500)`, [id])).toBe('23514');
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok) values ($1, 1, now(), false)`, [id])).toBe('23514');
    // A reply's text cannot be stored as the error.
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, error) values ($1, 1, now(), false, 'Service Unavailable: sk-ant-xyz')`, [id])).toBe('23514');
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status) values ($1, 1, now(), true, 200)`, [id])).toBe('ok');
    // Delivered: no further attempt, no change, no removal.
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, error) values ($1, 2, now(), false, 'timeout')`, [id])).toBe('23505');
    expect(await code(`update alert_delivery_attempts set ok = false, error = 'timeout', http_status = null where alert_id = $1`, [id])).toBe('42501');
    expect(await code(`delete from alert_delivery_attempts where alert_id = $1`, [id])).toBe('42501');
    expect(await code(`truncate alert_delivery_attempts`)).toBe('42501');
    // An attempt names a real alert.
    expect(await code(`insert into alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, error) values (999999999, 1, now(), false, 'timeout')`)).toBe('23503');
  });

  it('an address that is not http or https is refused before anything is sent', async () => {
    await expect(deliverAlerts(t.pool, { webhookUrl: 'file:///etc/passwd', config })).rejects.toThrow(/http or https/);
  });
});

describe('REQ-TECH-63: the delivery state is the team\'s only', () => {
  for (const setup of ['legacy', 'current'] as const) {
    it(`[${setup} defaults] a creator's session and anon can read or write neither the attempts nor the state view`, async () => {
      const db = await createLedgerTestDb(`tech63${setup}`, { supabaseDefaults: setup, poolSize: 2 });
      try {
        const { userId } = await makeCreator(db.pool, {});
        await raiseAlert(db.pool, { kind: 'job_failed', jobId: JOB });
        for (const role of ['authenticated', 'anon'] as const) {
          expect(await codeAs(db, role, `select * from public.alert_delivery_attempts`, [], userId)).toBe('42501');
          expect(await codeAs(db, role, `insert into public.alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status) select id, 1, now(), true, 200 from public.alerts`, [], userId)).toBe('42501');
          expect(await codeAs(db, role, `select * from ops_private.alert_delivery_state`, [], userId)).toBe('42501');
        }
      } finally {
        await db.drop();
      }
    });
  }
});
