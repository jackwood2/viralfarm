// docs/DECISIONS-REVIEW.md R-37 (REQ-TECH-63, REQ-PROD-64, REQ-PROD-79): the alert delivered to the team was chosen
// from a list written for the first design, so every kind of the current design arrived as "An alert was raised." with
// no creator or project. Now every alert kind raised anywhere in lib/ has a plain sentence of its own, and the body
// names the creator and the project (ids only) and what the alert says it cost; an unknown kind still says its kind and
// carries its fields, text values withheld (the detail may hold raw errors, OWASP: no personal data or secrets in a
// place outside our control).
//
// The scan below finds every kind raised in lib/: string literals in the calls that write alerts (raiseAlert, raise,
// alert, alertOnly, `insert into alerts`, the container alerts map, alertKind) and in lines that mention alerts. A new
// kind with no sentence fails this test. Literals found there that are NOT alert kinds are listed with why.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { alertPayload, ALERT_SENTENCES } from '../lib/ops';

/** Snake-case literals the scan finds that are not alert kinds: reasons, outcomes, task and flag names. */
const NOT_KINDS: Record<string, string> = {
  account_out_of_credit: 'lib/voice: an attempt\'s classification, mapped to voice_provider_out_of_credits',
  alert_delivery: 'lib/ops/history: an event type of the job history',
  alert_delivery_not_configured: 'lib/ops/health: a health flag',
  alerts_undelivered: 'lib/ops/health: a health flag',
  attempt_ended: 'lib/jobs: a reason passed with provider_calls_unconfirmed',
  late_report: 'lib/jobs: a reason passed with provider_calls_unconfirmed',
  lease_expired: 'lib/jobs: a reason passed with provider_calls_unconfirmed',
  operation_timeout: 'lib/jobs: a reason passed with provider_calls_unconfirmed',
  deliver_alerts: 'lib/ops/scheduler: a task name',
  raise_open_model_calls: 'lib/ops/scheduler: a task name',
  raise_voice_unconfirmed: 'lib/ops/scheduler: a task name (it raises voice_unconfirmed)',
  duplicate_event: 'lib/payments: an outcome of handling a notice',
  awaiting_payment: 'lib/payments: an outcome of handling a notice',
  refused_livemode: 'lib/payments: an outcome of handling a notice',
  not_charged: 'lib/ledger: a reservation state',
  reservation_released: 'lib/ledger: a reservation state',
};

function scanKinds(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  const add = (k: string, where: string) => { if (!found.has(k)) found.set(k, where); };
  const start = /raiseAlert\(|\braise\(|ctx\.alert\(|\balert\(|alertOnly\(|insert into (?:public\.)?alerts\b|CONTAINER_ALERTS = \{|alertKind:/g;
  const literal = /(?:kind:\s*|\(\s*(?:\w+(?:\.\w+)*,\s*)?|select\s+|[:?]\s*)'([a-z][a-z0-9]*(?:_[a-z0-9]+)+)'/g;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|mts|mjs)$/.test(e.name) && !/\.d\.mts$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
        for (const m of src.matchAll(start)) for (const k of src.slice(m.index, m.index + 300).matchAll(literal)) add(k[1], p);
        for (const line of src.split('\n')) {
          if (!/alert|raise/i.test(line)) continue;
          for (const k of line.matchAll(/'([a-z][a-z0-9]*(?:_[a-z0-9]+)+)'/g)) add(k[1], p);
        }
      }
    }
  };
  walk(dir);
  return found;
}

const FALLBACK = /no sentence of its own/;
const CREATOR = '0b5e3c1e-4a8e-4bd5-9d4f-1d2c3b4a5f60';
const PROJECT = '7c1f0e2d-3b4a-4c5d-8e6f-a1b2c3d4e5f6';

describe('every alert kind raised in lib/ has a plain sentence', () => {
  const kinds = scanKinds(path.resolve(__dirname, '..', 'lib'));

  it('the scan finds the kinds of the current design (a sanity check on the scan itself)', () => {
    for (const k of ['project_turn_crashed', 'voice_unconfirmed', 'render_stopped_by_host', 'container_not_started', 'payment_duplicate_subscription_paid', 'payment_first_payment_failed', 'model_call_open', 'gateway_spill_rejected', 'job_failed']) {
      expect(kinds.has(k), k).toBe(true);
    }
  });

  it('each one has its sentence (or is listed as not a kind, with why)', () => {
    const missing = [...kinds.keys()].filter((k) => !(k in NOT_KINDS) && !(k in ALERT_SENTENCES)).map((k) => `${k} (${kinds.get(k)})`);
    expect(missing).toEqual([]);
    for (const k of Object.keys(ALERT_SENTENCES)) expect(alertPayload({ id: 1, kind: k, job_id: null, created_at: new Date(), detail: {} }).message).not.toMatch(FALLBACK);
  });
});

describe('what the team reads', () => {
  it('names the creator and the project, says what happened and what it cost', () => {
    const p = alertPayload({ id: 7, kind: 'voice_unconfirmed', job_id: null, created_at: new Date('2027-01-05T10:00:00Z'), detail: { creatorId: CREATOR, projectId: PROJECT, entryId: 12, microCredits: 38_000_000, providerCostUsdMicros: 1_900, why: 'no answer: secret sk_live_abc' } });
    expect(p).toMatchObject({ creatorId: CREATOR, projectId: PROJECT });
    expect(p.message).toMatch(/voice/i);
    expect(p.text).toContain(`Creator ${CREATOR}`);
    expect(p.text).toContain(`project ${PROJECT}`);
    expect(p.text).toMatch(/38 credits/);
    expect(p.text).toMatch(/\$0\.0019/);
    expect(JSON.stringify(p)).not.toContain('sk_live_abc');
  });

  it('payment alerts name the creator from `creator` and the money in the payment\'s currency; a plan end says what was removed', () => {
    const p = alertPayload({ id: 8, kind: 'payment_duplicate_subscription_paid', job_id: null, created_at: new Date(), detail: { creator: CREATOR, invoice: 'in_123', paid: 1900, currency: 'usd' } });
    expect(p.creatorId).toBe(CREATOR);
    expect(p.projectId).toBeNull();
    expect(p.text).toMatch(/19\.00 USD/);
    expect(p.text).toMatch(/in_123/);
    const e = alertPayload({ id: 9, kind: 'payment_subscription_cancelled', job_id: null, created_at: new Date(), detail: { creator: CREATOR, subscription: 'sub_1', planEnd: { trimmed: true, expiredMicroCredits: 15_000_000_000, capCredits: 5000 } } });
    expect(e.text).toMatch(/15,000 plan credits/);
  });

  it('an alert with nothing costed says so', () => {
    const p = alertPayload({ id: 10, kind: 'container_not_started', job_id: null, created_at: new Date(), detail: { creatorId: CREATOR, projectId: PROJECT, microCredits: 0 } });
    expect(p.text).toMatch(/0 credits/);
    const q = alertPayload({ id: 11, kind: 'session_record_write_failed', job_id: null, created_at: new Date(), detail: { projectId: PROJECT } });
    expect(q.text).toMatch(/No cost is recorded with this alert/);
  });

  it('an unknown kind says its kind and carries its fields; text values are withheld, ids and numbers kept', () => {
    const p = alertPayload({ id: 12, kind: 'brand_new_kind', job_id: null, created_at: new Date(), detail: { creatorId: CREATOR, count: 3, ok: false, invoice: 'in_9', note: 'Bearer abc.def password=hunter2', nested: { a: 1 } } });
    expect(p.message).toMatch(/brand_new_kind/);
    expect(p.message).toMatch(FALLBACK);
    expect(p.fields).toEqual({ creatorId: CREATOR, count: 3, ok: false, invoice: 'in_9', note: '(text withheld)', nested: '(withheld)' });
    expect(JSON.stringify(p)).not.toMatch(/hunter2|Bearer/);
  });

  it('ids that are not ids are not passed on', () => {
    const p = alertPayload({ id: 13, kind: 'voice_failed', job_id: null, created_at: new Date(), detail: { creatorId: 'robert"); drop table', projectId: 42 } });
    expect(p.creatorId).toBeNull();
    expect(p.projectId).toBeNull();
  });
});
