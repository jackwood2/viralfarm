// REQ-TECH-67 (proposed, 2026-12-04): a provider's cost survives a worker that dies mid-stage. Every paid call is
// recorded before it is sent (openProviderCall) and when its reply is read (closeProviderCall); the stage's own report
// counts its attempt's calls once; a dead attempt's calls are counted by expireLeases or the sweep, an open one at its
// worst case, flagged unconfirmed, with one alert per attempt; the health report and the cost report show them as their
// own line. The tables are append-only for every connection, under plain Postgres and both Supabase default-privilege
// set-ups.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, workerStep, usd } from './helpers/jobs-db';
import { opsTestConfig } from './helpers/ops-db';
import { claimNextStage, finishStage, failAttempt, reportRefusal, expireLeases, sweepStaleJobs, sweepProviderCalls, type Claim } from '../lib/jobs';
import { openProviderCall, closeProviderCall, runReserved, LedgerError } from '../lib/ledger';
import { health, costReport } from '../lib/ops';
import { RunBudget, gatedModelCall, loadAgentConfig, pricingForStage, type ModelClient } from '../lib/agent';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech67', { poolSize: 20 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });

/** A job past screening, its timeline stage claimed (worst case 30 credits). */
async function claimedTimeline(clock = new FakeClock()) {
  const { channelIds, creatorId } = await makeCreator(t.pool, { autopilotCap: 100_000 });
  const job = await newJob(t.pool, channelIds[0], clock);
  await workerStep(t.pool, { workerId: 'screener', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
  const claim = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage: 'timeline', attempt: 1 });
  return { clock, job, claim: claim!, channelId: channelIds[0], creatorId };
}

const open = (c: Claim, worst: number, id = randomUUID(), provider = 'llm') =>
  openProviderCall(t.pool, { callId: id, jobId: c.jobId, stage: c.stage, attempt: c.attempt, provider, unit: 'tokens', worstCaseMicros: worst }).then((r) => ({ id, r }));

async function costRows(jobId: string, stage = 'timeline') {
  const r = await t.pool.query(
    `select g.cost_micros::int as cost, g.borne_by, g.charged_micros::int as charged,
            coalesce((select json_agg(json_build_object('counted', l.counted_micros::int, 'unconfirmed', l.unconfirmed) order by l.call_id)
                        from cost_log_calls l where l.cost_log_id = g.id), '[]'::json) as calls
       from cost_log g where g.job_id = $1 and g.stage = $2 order by g.id`,
    [jobId, stage],
  );
  return r.rows;
}

describe('REQ-TECH-67: calls recorded in flight', () => {
  it('the stage\'s report counts its calls once: one row, charged as usual, each call linked to it', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const a = await open(claim, 100_000);
    const b = await open(claim, 100_000);
    expect(a.r).toEqual({ ok: true, replay: false });
    expect(await closeProviderCall(t.pool, { callId: a.id, actualMicros: 30_000, units: 300 })).toEqual({ recorded: true, alreadyCounted: false, overWorstCase: false });
    await closeProviderCall(t.pool, { callId: b.id, actualMicros: 20_000, units: 200, providerRequestId: 'req_1' });
    const f = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, token: claim.token, stage: 'timeline', resultRef: 'x', now: clock.now(),
      cost: { provider: 'llm', unit: 'tokens', unitsUsed: 500, costMicros: 50_000 } });
    expect(f.ok).toBe(true);
    const rows = await costRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cost: 50_000, borne_by: 'cap', charged: 50_000 });
    expect(rows[0].calls.map((x: { counted: number }) => x.counted).sort()).toEqual([20_000, 30_000]);
    expect(rows[0].calls.every((x: { unconfirmed: boolean }) => !x.unconfirmed)).toBe(true);
    // the sweep finds nothing left to count
    expect(await sweepProviderCalls(t.pool, {}, ledgerTestConfig())).toMatchObject({ attempts: 0, errors: [] });
    expect(await costRows(job.id)).toHaveLength(1);
  });

  it('a report below what its calls count is raised to their sum and alerted; an open call counts at its worst case, flagged', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const a = await open(claim, 100_000);
    await closeProviderCall(t.pool, { callId: a.id, actualMicros: 40_000, units: 1 });
    await open(claim, 70_000); // never closed
    await finishStage(t.pool, { jobId: job.id, fence: claim.fence, token: claim.token, stage: 'timeline', resultRef: 'x', now: clock.now(),
      cost: { provider: 'llm', unit: 'tokens', unitsUsed: 1, costMicros: 10_000 } });
    const rows = await costRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].cost).toBe(110_000);
    expect(rows[0].calls.filter((x: { unconfirmed: boolean }) => x.unconfirmed)).toEqual([{ counted: 70_000, unconfirmed: true }]);
    const al = await t.pool.query(`select detail from alerts where job_id = $1 and kind = 'reported_cost_below_calls'`, [job.id]);
    expect(al.rows.map((r) => r.detail)).toEqual([{ stage: 'timeline', attempt: 1, reportedCostMicros: 10_000, callsCountedMicros: 110_000 }]);
    const st = await t.pool.query(`select actual_cost_micros::int as c from job_stages where job_id = $1 and stage = 'timeline'`, [job.id]);
    expect(st.rows[0].c).toBe(110_000);
  });

  it('a worker that dies mid-stage: its lease runs out, its calls reach the cost log (the open one at its worst case, unconfirmed), one alert; the health and cost reports show them', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const a = await open(claim, 100_000);
    await closeProviderCall(t.pool, { callId: a.id, actualMicros: 12_000, units: 120 });
    const b = await open(claim, 250_000); // sent; the worker is killed before the reply is read
    expect(b.r.ok).toBe(true);
    // nothing in the cost log yet; the reports show them as not yet counted
    const before = await costReport(t.pool, { jobId: job.id }, ledgerTestConfig());
    expect(before.providerCalls.notYetCounted).toMatchObject({ calls: 2, open: 1, micros: 262_000 });
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const rows = await costRows(job.id);
    expect(rows.map((r) => ({ cost: r.cost, borne_by: r.borne_by, calls: r.calls }))).toEqual([
      { cost: 12_000, borne_by: 'viralfarm', calls: [{ counted: 12_000, unconfirmed: false }] },
      { cost: 250_000, borne_by: 'viralfarm', calls: [{ counted: 250_000, unconfirmed: true }] },
    ]);
    const al = await t.pool.query(`select detail from alerts where job_id = $1 and kind = 'provider_calls_unconfirmed'`, [job.id]);
    expect(al.rows).toHaveLength(1);
    expect(al.rows[0].detail).toMatchObject({ stage: 'timeline', attempt: 1, calls: 2, unconfirmedCalls: 1, unconfirmedMicros: 250_000, reason: 'lease_expired' });
    // a second expiry run or sweep changes nothing
    await expireLeases(t.pool, { now: clock.now() }, config);
    await sweepProviderCalls(t.pool, {}, ledgerTestConfig());
    expect(await costRows(job.id)).toHaveLength(2);
    const after = await costReport(t.pool, { jobId: job.id }, ledgerTestConfig());
    expect(after.providerCalls.unconfirmed).toEqual({ calls: 1, micros: 250_000, credits: 25 });
    expect(after.providerCalls.notYetCounted).toMatchObject({ calls: 0, micros: 0 });
    const h = await health(t.pool, { config: opsTestConfig(), ledgerConfig: ledgerTestConfig() });
    expect(h.providerCalls.unconfirmed.calls).toBeGreaterThanOrEqual(1);
    expect(h.flags).toContain('provider_calls_unconfirmed');
    // the reply read late: recorded, but the cost log keeps the worst case it already counted
    expect(await closeProviderCall(t.pool, { callId: b.id, actualMicros: 9_000, units: 90 })).toEqual({ recorded: true, alreadyCounted: true, overWorstCase: false });
    expect(await costRows(job.id)).toHaveLength(2);
  });

  it('a late worker\'s report after its calls were counted adds only what the calls do not already count (bounded by the stage\'s worst case)', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const a = await open(claim, 100_000);
    await closeProviderCall(t.pool, { callId: a.id, actualMicros: 51_000, units: 1 });
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const r = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, token: claim.token, stage: 'timeline', resultRef: 'late', now: clock.now(),
      cost: { provider: 'llm', unit: 'tokens', unitsUsed: 1, costMicros: 60_000 } });
    expect(r).toMatchObject({ ok: false, reason: 'not_current' });
    const late = await t.pool.query(`select cost_micros::int as c from cost_log where job_id = $1 and operation_key like '%:late'`, [job.id]);
    expect(late.rows).toEqual([{ c: 9_000 }]);
    const total = await t.pool.query(`select sum(cost_micros)::int as s from cost_log where job_id = $1 and stage = 'timeline'`, [job.id]);
    expect(total.rows[0].s).toBe(60_000);
  });

  it('a call is refused before it is sent once its attempt no longer holds the claim', async () => {
    const { job, claim, clock } = await claimedTimeline();
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    const id = randomUUID();
    expect(await openProviderCall(t.pool, { callId: id, jobId: job.id, stage: 'timeline', attempt: claim.attempt, provider: 'llm', unit: 'tokens', worstCaseMicros: 1 }))
      .toEqual({ ok: false, reason: 'attempt_not_open' });
    // the wrong attempt number, too
    const c2 = await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    expect(c2?.attempt).toBe(2);
    expect((await openProviderCall(t.pool, { callId: randomUUID(), jobId: job.id, stage: 'timeline', attempt: 1, provider: 'llm', unit: 'tokens', worstCaseMicros: 1 })).ok).toBe(false);
    expect((await open(c2!, 5)).r.ok).toBe(true);
    const n = await t.pool.query(`select count(*)::int as n from provider_calls where call_id = $1`, [id]);
    expect(n.rows[0].n).toBe(0);
  });

  it('failing or refusing an attempt counts each of its calls on its own row and logs only the rest of the report', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const a = await open(claim, 100_000);
    await closeProviderCall(t.pool, { callId: a.id, actualMicros: 7_000, units: 1 });
    await failAttempt(t.pool, { jobId: job.id, fence: claim.fence, token: claim.token, stage: 'timeline', error: 'x', now: clock.now(),
      cost: { provider: 'llm', unit: 'tokens', unitsUsed: 1, costMicros: 10_000 } }, config);
    expect((await costRows(job.id)).map((r) => [r.cost, r.borne_by, r.calls.length])).toEqual([[7_000, 'viralfarm', 1], [3_000, 'viralfarm', 0]]);
    const c2 = await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    const b = await open(c2!, 100_000);
    await closeProviderCall(t.pool, { callId: b.id, actualMicros: 4_000, units: 1 });
    await reportRefusal(t.pool, { jobId: job.id, fence: c2!.fence, token: c2!.token, stage: 'timeline', reason: 'no', now: clock.now() });
    expect((await costRows(job.id)).map((r) => r.cost)).toEqual([7_000, 3_000, 4_000]);
  });

  it('a stuck job failed by the sweep: its open attempt\'s calls are counted, unconfirmed, with one alert', async () => {
    const { job, claim, clock } = await claimedTimeline();
    await open(claim, 33_000);
    await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 7 * 3600_000) }, ledgerTestConfig({ reservationMaxAgeSeconds: 3600 }));
    const rows = await costRows(job.id);
    expect(rows.map((r) => ({ cost: r.cost, calls: r.calls }))).toEqual([{ cost: 33_000, calls: [{ counted: 33_000, unconfirmed: true }] }]);
    const al = await t.pool.query(`select detail->>'reason' as reason from alerts where job_id = $1 and kind = 'provider_calls_unconfirmed'`, [job.id]);
    expect(al.rows).toEqual([{ reason: 'stuck' }]);
  });

  it('a call outside a job: runReserved counts it once; one left open past OPERATION_TIMEOUT is counted by the sweep', async () => {
    const { channelIds: [channelId] } = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const key = `caption:${randomUUID()}`;
    const r = await runReserved(t.pool, { channelId, capKind: 'autopilot', worstCaseCostMicros: usd(10), operationKey: key, provider: 'llm', unit: 'tokens' }, async () => {
      const id = randomUUID();
      await openProviderCall(t.pool, { callId: id, operationKey: key, provider: 'llm', unit: 'tokens', worstCaseMicros: usd(10) });
      await closeProviderCall(t.pool, { callId: id, actualMicros: 25_000, units: 10 });
      return { status: 'ok', value: 'caption', costMicros: 25_000, unitsUsed: 10 };
    }, ledgerTestConfig());
    expect(r).toMatchObject({ status: 'done', chargedCredits: 3 });
    const rows = await t.pool.query(`select cost_micros::int as c, (select count(*)::int from cost_log_calls l where l.cost_log_id = g.id) as calls from cost_log g where operation_key = $1`, [key]);
    expect(rows.rows).toEqual([{ c: 25_000, calls: 1 }]);
    // a stray call outside a job, never closed
    const key2 = `caption:${randomUUID()}`;
    await openProviderCall(t.pool, { callId: randomUUID(), operationKey: key2, provider: 'llm', unit: 'tokens', worstCaseMicros: 8_000 });
    expect((await sweepProviderCalls(t.pool, {}, ledgerTestConfig())).operations).toBe(0); // not yet past the timeout
    const swept = await sweepProviderCalls(t.pool, { now: new Date(Date.now() + 3600_000) }, ledgerTestConfig({ operationTimeoutSeconds: 600 }));
    expect(swept.operations).toBe(1);
    const rows2 = await t.pool.query(`select cost_micros::int as c from cost_log where operation_key = $1`, [key2]);
    expect(rows2.rows).toEqual([{ c: 8_000 }]);
  });

  it('the same open or close again is a replay; with other figures it is refused; an unconfirmed close counts at the worst case', async () => {
    const { claim } = await claimedTimeline();
    const id = randomUUID();
    const input = { callId: id, jobId: claim.jobId, stage: claim.stage, attempt: claim.attempt, provider: 'llm', unit: 'tokens', worstCaseMicros: 9_000 };
    expect(await openProviderCall(t.pool, input)).toEqual({ ok: true, replay: false });
    expect(await openProviderCall(t.pool, input)).toEqual({ ok: true, replay: true });
    await expect(openProviderCall(t.pool, { ...input, worstCaseMicros: 9_001 })).rejects.toBeInstanceOf(LedgerError);
    expect(await closeProviderCall(t.pool, { callId: id, actualMicros: 1, units: 0, confirmed: false })).toMatchObject({ recorded: true });
    expect(await closeProviderCall(t.pool, { callId: id, actualMicros: 5, units: 0, confirmed: false })).toMatchObject({ recorded: false });
    await expect(closeProviderCall(t.pool, { callId: id, actualMicros: 5, units: 0 })).rejects.toBeInstanceOf(LedgerError);
    const k = await t.pool.query(`select actual_micros::int as a, confirmed from provider_call_closes where call_id = $1`, [id]);
    expect(k.rows).toEqual([{ a: 9_000, confirmed: false }]);
    await expect(closeProviderCall(t.pool, { callId: randomUUID(), actualMicros: 1, units: 0 })).rejects.toMatchObject({ code: 'not_found' });
    // a cost above the worst case is recorded as it is, and alerted
    const over = await open(claim, 100);
    expect(await closeProviderCall(t.pool, { callId: over.id, actualMicros: 101, units: 1 })).toMatchObject({ overWorstCase: true });
    const al = await t.pool.query(`select count(*)::int as n from alerts where kind = 'provider_call_over_worst_case' and detail->>'callId' = $1`, [over.id]);
    expect(al.rows[0].n).toBe(1);
  });

  it('opening a call races the end of its attempt: every call recorded is counted in the end; none is left uncounted', async () => {
    for (let i = 0; i < 12; i++) {
      const { job, claim, clock } = await claimedTimeline();
      clock.advance(61);
      const [o] = await Promise.all([open(claim, 1_000 + i), expireLeases(t.pool, { now: clock.now() }, config)]);
      const left = await t.pool.query(
        `select count(*)::int as n from provider_calls p where p.job_id = $1 and not exists (select 1 from cost_log_calls l where l.call_id = p.call_id)`,
        [job.id],
      );
      expect(left.rows[0].n, `round ${i}: ${JSON.stringify(o.r)}`).toBe(0);
      const rows = await costRows(job.id);
      expect(rows.length).toBe(o.r.ok ? 1 : 0);
    }
  });

  it('the agent gate hands the control plane a call id before the call and the same id on its record after: the pattern lib/pipeline wires', async () => {
    const { job, claim, clock } = await claimedTimeline();
    const ceilings = { maxRounds: 1, maxTokens: 10_000 };
    const pricing = pricingForStage('timeline', loadAgentConfig({ AGENT_MODEL: 'claude-sonnet-5-5' }), ceilings);
    const closes: Promise<unknown>[] = [];
    const budget = new RunBudget({
      stage: 'timeline', ceilings, pricing,
      beforePaidCall: async (i) => {
        const r = await openProviderCall(t.pool, { callId: i.callId, jobId: job.id, stage: 'timeline', attempt: claim.attempt, provider: 'anthropic', unit: 'tokens', worstCaseMicros: i.worstCaseMicros });
        return r.ok ? { ok: true } : { ok: false, reason: 'the attempt no longer holds its claim' };
      },
      onCall: (c) => {
        const units = c.usage ? c.usage.inputTokens + c.usage.outputTokens + c.usage.cacheReadTokens + c.usage.cacheWrite5mTokens + c.usage.cacheWrite1hTokens : 0;
        closes.push(closeProviderCall(t.pool, { callId: c.callId!, actualMicros: c.costMicros, units, providerRequestId: c.providerRequestId ?? null, confirmed: c.usage !== null }));
      },
    });
    const client: ModelClient = {
      async countTokens() { return 100; },
      async send() { return { content: [], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 }, requestId: 'req_x' }; },
    };
    const r = await gatedModelCall(budget, client, { model: pricing.apiModel, system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], tools: [] });
    expect(r.ok).toBe(true);
    await Promise.all(closes);
    const rec = budget.calls[0];
    const k = await t.pool.query(`select actual_micros::int as a, units_used::int as u, provider_request_id as rid from provider_call_closes where call_id = $1`, [rec.callId]);
    expect(k.rows).toEqual([{ a: rec.costMicros, u: 120, rid: 'req_x' }]);
    await finishStage(t.pool, { jobId: job.id, fence: claim.fence, token: claim.token, stage: 'timeline', resultRef: 'x', now: clock.now(),
      cost: { provider: 'anthropic', unit: 'tokens', unitsUsed: 120, costMicros: budget.spentMicros } });
    const rows = await costRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].cost).toBe(budget.spentMicros);
  });
});

describe('REQ-TECH-67: what the agent gate tells the control plane about each call', () => {
  const ceilings = { maxRounds: 3, maxTokens: 10_000 };
  const pricing = pricingForStage('timeline', loadAgentConfig({ AGENT_MODEL: 'claude-sonnet-5-5' }), ceilings);
  const req = { model: pricing.apiModel, system: 's', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'x' }] }], tools: [] };
  const reply = async () => ({ content: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1 } });

  it('a call the control plane said yes to and that is then not sent (stopped after the yes, or the yes came after a stop) is reported by onCallNotSent with its id', async () => {
    const ac = new AbortController();
    const notSent: string[] = [];
    const asked: string[] = [];
    const b = new RunBudget({
      stage: 'timeline', ceilings, pricing, signal: ac.signal, onCallNotSent: (id) => notSent.push(id),
      beforePaidCall: (i) => { asked.push(i.callId); ac.abort('lost the claim'); return { ok: true }; },
    });
    const r = await gatedModelCall(b, { async countTokens() { return 10; }, send: reply }, req);
    expect(r).toMatchObject({ ok: false, outcome: { cause: 'aborted' } });
    expect(notSent).toEqual(asked);
    expect(b.calls).toEqual([]);
    // the yes arrives after the stop: reported too, once it arrives
    const ac2 = new AbortController();
    const notSent2: string[] = [];
    let answer: (v: { ok: true }) => void = () => {};
    const b2 = new RunBudget({
      stage: 'timeline', ceilings, pricing, signal: ac2.signal, onCallNotSent: (id) => notSent2.push(id),
      beforePaidCall: () => new Promise((res) => { answer = res; }),
    });
    const p = gatedModelCall(b2, { async countTokens() { return 10; }, send: reply }, req);
    await new Promise((res) => setTimeout(res, 10));
    ac2.abort('lost');
    expect(await p).toMatchObject({ ok: false, outcome: { cause: 'aborted' } });
    answer({ ok: true });
    await new Promise((res) => setTimeout(res, 10));
    expect(notSent2).toHaveLength(1);
  });

  it('a call refused because calls in flight hold what is left can be told from one refused at the used-up ceiling (tokensHeld)', async () => {
    const b = new RunBudget({ stage: 'timeline', ceilings, pricing });
    let release: () => void = () => {};
    const slow: ModelClient = { async countTokens() { return 1_000; }, async send() { await new Promise<void>((r) => { release = r; }); return reply(); } };
    const first = gatedModelCall(b, slow, req);
    await new Promise((res) => setTimeout(res, 10));
    const second = await gatedModelCall(b, slow, req);
    expect(second).toEqual({ ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } });
    expect(b.tokensHeld).toBeGreaterThan(0);
    release();
    expect((await first).ok).toBe(true);
    expect(b.tokensHeld).toBe(0);
    // with nothing in flight, the same call now goes ahead: the ceiling was never used up
    const third = await gatedModelCall(b, { async countTokens() { return 1_000; }, send: reply }, req);
    expect(third.ok).toBe(true);
  });
});

describe('REQ-TECH-67: the tables are append-only and internal, whatever the default privileges', () => {
  for (const setup of ['plain', 'legacy', 'current'] as const) {
    it(`[${setup}] update, delete and truncate refused for the owner and service_role; anon and authenticated hold nothing; the database computes what a link counts`, async () => {
      const db = setup === 'plain' ? t : await createLedgerTestDb(`tech67${setup}`, { poolSize: 4, supabaseDefaults: setup });
      try {
        const { channelIds } = await makeCreator(db.pool, { autopilotCap: 100_000 });
        const clock = new FakeClock();
        const job = await newJob(db.pool, channelIds[0], clock);
        const claim = (await claimNextStage(db.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config))!;
        const id = randomUUID();
        // as service_role, through the library
        const c: pg.Client = await db.connect();
        try {
          await c.query('begin');
          await c.query('set local role service_role');
          expect(await openProviderCall(c, { callId: id, jobId: job.id, stage: claim.stage, attempt: claim.attempt, provider: 'llm', unit: 'tokens', worstCaseMicros: 500 })).toMatchObject({ ok: true });
          await closeProviderCall(c, { callId: id, actualMicros: 400, units: 4 });
          const g = await c.query(`insert into cost_log (job_id, stage, provider, unit, units_used, cost_micros, borne_by) values ($1, 'screen', 'llm', 'tokens', 0, 400, 'viralfarm') returning id`, [job.id]);
          // a writer's own figures for a link are replaced by the database's
          await c.query(`insert into cost_log_calls (call_id, cost_log_id, counted_micros, unconfirmed) values ($1, $2, 1, true)`, [id, g.rows[0].id]);
          await c.query('commit');
        } finally {
          await c.end();
        }
        const l = await db.pool.query(`select counted_micros::int as c, unconfirmed from cost_log_calls where call_id = $1`, [id]);
        expect(l.rows).toEqual([{ c: 400, unconfirmed: false }]);
        for (const table of ['provider_calls', 'provider_call_closes', 'cost_log_calls']) {
          for (const role of ['owner', 'service_role'] as const) {
            for (const sql of [`update public.${table} set call_id = call_id`, `delete from public.${table}`, `truncate public.${table} cascade`]) {
              const cc = await db.connect();
              try {
                await cc.query('begin');
                if (role !== 'owner') await cc.query('set local role service_role');
                await expect(cc.query(sql), `${setup} ${role} ${sql}`).rejects.toMatchObject({ code: '42501' });
              } finally {
                await cc.query('rollback').catch(() => {});
                await cc.end();
              }
            }
          }
          for (const role of ['anon', 'authenticated']) {
            for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
              const r = await db.pool.query(`select has_table_privilege($1, $2, $3) as ok`, [role, `public.${table}`, priv]);
              expect(r.rows[0].ok, `${setup} ${role} ${priv} ${table}`).toBe(false);
            }
          }
          for (const priv of ['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
            const r = await db.pool.query(`select has_table_privilege('service_role', $1, $2) as ok`, [`public.${table}`, priv]);
            expect(r.rows[0].ok, `${setup} service_role ${priv} ${table}`).toBe(false);
          }
          const rls = await db.pool.query(`select relrowsecurity from pg_class where oid = $1::regclass`, [`public.${table}`]);
          expect(rls.rows[0].relrowsecurity).toBe(true);
        }
        for (const seq of ['provider_calls_id_seq', 'provider_call_closes_id_seq']) {
          for (const role of ['anon', 'authenticated', 'service_role']) {
            for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
              const r = await db.pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, `public.${seq}`, priv]);
              expect(r.rows[0].ok, `${setup} ${role} ${priv} ${seq}`).toBe(false);
            }
          }
        }
      } finally {
        if (db !== t) await db.drop();
      }
    });
  }
});
