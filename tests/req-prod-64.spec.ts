// REQ-PROD-64 (the refund part only): the team can give credits back by hand; a refund is its own
// entry on the creator's balance, recording who gave it and why.
// RTM: a refund by the team is one entry with who and why and raises the balance; a worker killed mid-work
// produces one report to the team carrying the cost the creator was charged for the lost work.
// The refund half is lib/credits'; the crash report and the team's refund from it are lib/projects' (the
// second describe below, with a worker process killed by SIGKILL: tests/helpers/projects-child-worker.ts).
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

// ---------------------------------------------------------------------------------------------------
// The crash report (lib/projects)
// ---------------------------------------------------------------------------------------------------
import { createProject, crashReports, refundCrash } from '../lib/projects';
import {
  projectWorld, creatorWithCredits, projectEnv, runAndKillWorker, waitForLeaseToLapse, ScriptedRunner, PROJECT_ENV,
  type ProjectWorld,
} from './helpers/projects-fakes';
import { expectedMicroCredits } from './helpers/credits-db';

describe('REQ-PROD-64 every crash of a worker is reported to the team, with what the creator was charged for the lost work', () => {
  let w: ProjectWorld;
  beforeAll(async () => (w = await projectWorld('cprod64crash')));
  afterAll(async () => w?.drop());
  const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);

  it('a killed worker produces one report carrying the turn\'s cost and the cost after its last save; the team refunds from it', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    // the dead worker's agent spends $0.003 before its save and $0.002 after it
    await runAndKillWorker(w, { workerId: 'dies', env: projectEnv({ PROJECT_LEASE_MS: '1500' }), costBeforeSave: 3_000, costAfterSave: 2_000 });
    expect(await crashReports(w.t.pool, { projectId })).toEqual([]); // not known until the lease lapses
    await waitForLeaseToLapse(w.t.pool, projectId);

    const runner = new ScriptedRunner(w.t.pool, w.sessions);
    runner.then(() => ({ kind: 'question', text: 'q' }));
    const alertsBefore = (await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'project_turn_crashed'`)).rows[0].n;
    await w.worker({ runner }).runOnce();
    // a second worker looking finds nothing more to report
    expect(await w.worker({ runner }).runOnce()).toEqual({ ran: false, crashed: [] });

    const reports = await crashReports(w.t.pool, { projectId });
    expect(reports).toHaveLength(1);
    const r = reports[0];
    expect(r).toMatchObject({
      projectId, creatorId, worker: 'dies', savePoints: 1,
      turnCostUsdMicros: 5_000,
      turnMicroCredits: expectedMicroCredits(3_000, COVERS) + expectedMicroCredits(2_000, COVERS),
      lostCostUsdMicros: 2_000,
      lostMicroCredits: expectedMicroCredits(2_000, COVERS),
      refund: null,
    });
    const alerts = (await w.t.pool.query(`select detail from alerts where kind = 'project_turn_crashed' order by id`)).rows.slice(alertsBefore);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].detail).toMatchObject({
      projectId, turnId: r.turnId, creatorId, worker: 'dies',
      providerCostUsdMicros: 5_000, lostProviderCostUsdMicros: 2_000, lostMicroCredits: r.lostMicroCredits,
    });

    // the team gives back what the lost work cost: one refund entry, naming the project, with who and why
    const before = await balance(w.t.pool, creatorId);
    const given = await refundCrash(w.t.pool, { turnId: r.turnId, givenBy: 'team:support', reason: 'worker crashed; lost work refunded' });
    expect(given.entry).toMatchObject({ kind: 'refund', projectId, microCredits: r.lostMicroCredits, refundBy: 'team:support', refundReason: 'worker crashed; lost work refunded' });
    expect(await balance(w.t.pool, creatorId)).toBe(before + r.lostMicroCredits);
    const again = await refundCrash(w.t.pool, { turnId: r.turnId, givenBy: 'team:support', reason: 'worker crashed; lost work refunded' });
    expect(again.duplicate).toBe(true);
    expect(await balance(w.t.pool, creatorId)).toBe(before + r.lostMicroCredits);
    expect((await crashReports(w.t.pool, { projectId }))[0].refund).toEqual({ entryId: given.entry.id, microCredits: r.lostMicroCredits, givenBy: 'team:support', reason: 'worker crashed; lost work refunded' });
  });

  it('M11: a voice charge returned during the lost work is not counted in it (the crash report nets voice_return)', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await runAndKillWorker(w, { workerId: 'dies-v', env: projectEnv({ PROJECT_LEASE_MS: '1500' }), costBeforeSave: 3_000, costAfterSave: 2_000, voiceReturnedAfterSave: 7_000 });
    await waitForLeaseToLapse(w.t.pool, projectId);
    const kinds = (await w.t.pool.query(`select kind from credit_entries where project_id = $1 order by id`, [projectId])).rows.map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['voice', 'voice_return']));
    const runner = new ScriptedRunner(w.t.pool, w.sessions);
    runner.then(() => ({ kind: 'question', text: 'q' }));
    await w.worker({ runner }).runOnce();
    const [r] = await crashReports(w.t.pool, { projectId });
    expect(r).toMatchObject({
      worker: 'dies-v',
      turnCostUsdMicros: 5_000,
      turnMicroCredits: expectedMicroCredits(3_000, COVERS) + expectedMicroCredits(2_000, COVERS),
      lostCostUsdMicros: 2_000,
      lostMicroCredits: expectedMicroCredits(2_000, COVERS),
    });
  });

  it('a refund is given only for a crashed turn', async () => {
    await expect(refundCrash(w.t.pool, { turnId: '00000000-0000-4000-8000-000000000000', givenBy: 'team', reason: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });
});
