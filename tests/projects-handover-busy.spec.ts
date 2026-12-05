// Two fixes from docs/DECISIONS-REVIEW.md (docs/handover/delete-and-team-page.md, items 2 and 3):
//
// R-7  A turn handed over at a normal stop of the worker (ProjectWorker.drain, on SIGTERM) has its own outcome,
//      `handed_over`: not raised as a crash, in no crash report, not refundable as a crash, nothing recorded as lost,
//      charged nothing extra (what it ran stays charged once; the next worker goes on from the save without redoing
//      it). A real crash (a worker killed) is unchanged: `crashed`, raised, reported, refundable.
// R-9  REQ-PROD-74 as now worded: "a message sent while the agent works is refused with a plain note that the agent is
//      busy, and nothing is charged for it". The refusal comes BEFORE the screening request: a send while the agent
//      works, and a second send while the first is being screened (two tabs), make no screening request and are
//      charged nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance } from '../lib/credits';
import {
  BUSY_MESSAGE, conversation, crashReports, createProject, HANDED_OVER_MESSAGE, projectState, ProjectsError, refundCrash,
  requestRemake, sendInput, type ScreeningRequest, type ScreeningVerdict, type Screener,
} from '../lib/projects';
import { plainForCreator } from '../web/server/plain';
import {
  creatorWithCredits, PROJECT_ENV, projectEnv, projectWorld, runAndKillWorker, ScriptedRunner, StandInScreener, waitForLeaseToLapse,
  type ProjectWorld,
} from './helpers/projects-fakes';
import { expectedMicroCredits } from './helpers/credits-db';

let w: ProjectWorld;
beforeAll(async () => { w = await projectWorld('handbusy'); }, 60_000);
afterAll(async () => { await w?.drop(); });
const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);
const entries = async (projectId: string) =>
  (await w.t.pool.query(`select kind, micro_credits::bigint::text as m, provider_cost_usd_micros::bigint::text as usd from credit_entries where project_id = $1 order by id`, [projectId])).rows;
const crashAlerts = async (projectId: string) =>
  (await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'project_turn_crashed' and detail->>'projectId' = $1`, [projectId])).rows[0].n;

describe('R-7: a turn handed over at a normal stop of the worker', () => {
  it('is recorded `handed_over`: charged once, nothing lost, not raised, in no crash report, not refundable as a crash; the next worker goes on in the same conversation', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'a film cut by a deploy', wants: 'video' })).toMatchObject({ ok: true });

    const runner = new ScriptedRunner(w.t.pool, w.sessions);
    const w1 = w.worker({ runner, workerId: 'deploying' });
    runner.then(async (c) => {
      c.write('film/film.js', '// before the save');
      await c.modelCall(2_000);
      w1.drain(); // SIGTERM arrives (tools/worker/run-worker.ts calls drain)
      await c.save('the film'); // the next save point: the turn is handed over here
      // anything after it is not done by this worker
      expect(c.input.signal.aborted).toBe(true);
      return { kind: 'failed', reason: 'aborted by the hand-over', ours: true };
    });
    expect(await w1.runOnce()).toMatchObject({ ran: true, projectId, outcome: 'handed_over', crashed: [] });

    const turns = (await w.t.pool.query(
      `select id, outcome, ours, outcome_detail, internal_reason, cost_usd_micros::text as usd, micro_credits::text as mc,
              lost_cost_usd_micros, lost_micro_credits, save_points from project_turns where project_id = $1 order by started_at`,
      [projectId],
    )).rows;
    expect(turns).toHaveLength(1);
    const t = turns[0];
    expect(t).toMatchObject({
      outcome: 'handed_over', ours: true, outcome_detail: { message: HANDED_OVER_MESSAGE },
      usd: '2000', mc: String(expectedMicroCredits(2_000, COVERS)), lost_cost_usd_micros: null, lost_micro_credits: null,
    });
    expect(t.internal_reason).toMatch(/^handed over at a save point: worker deploying was stopping/);
    // Not a crash: no alert, no report, no crash refund.
    expect(await crashAlerts(projectId)).toBe(0);
    expect(await crashReports(w.t.pool, { projectId })).toEqual([]);
    await expect(refundCrash(w.t.pool, { turnId: t.id, givenBy: 'team (test)', reason: 'not a crash' })).rejects.toMatchObject({ code: 'not_found' });
    // Queued again at once, no lease to wait out.
    expect((await w.t.pool.query(`select status, lease_holder from projects where id = $1`, [projectId])).rows[0]).toEqual({ status: 'queued', lease_holder: null });

    // The next worker carries it on from the save, in the same conversation; nothing is done or charged twice.
    const before = await entries(projectId);
    runner.then(async (c) => {
      expect(c.input.input).toEqual({ kind: 'resume' });
      expect(c.history.length).toBeGreaterThan(0);
      return { kind: 'question', text: 'Which colour?' };
    });
    expect(await w.worker({ runner, workerId: 'next' }).runOnce()).toMatchObject({ outcome: 'question', crashed: [] });
    expect(await entries(projectId)).toEqual(before); // the second turn spent nothing; the first one's charge is there once
    expect(before.filter((e) => e.kind === 'model')).toEqual([{ kind: 'model', m: String(-expectedMicroCredits(2_000, COVERS)), usd: '2000' }]);
    const all = (await w.t.pool.query(`select outcome, session_id_in, runner_input_kind from project_turns where project_id = $1 order by started_at`, [projectId])).rows;
    expect(all.map((r) => r.outcome)).toEqual(['handed_over', 'question']);
    expect(all[1].runner_input_kind).toBe('resume');
    expect(all[1].session_id_in).toBeTruthy();

    // What the creator sees: the work went on (no "interrupted", no fault); the last outcome is the question.
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.lastOutcome).toEqual({ kind: 'question', text: 'Which colour?' });
    const lines = await conversation(w.t.pool, { projectId, creatorId });
    expect(lines.filter((l) => l.from === 'agent').map((l) => [l.from === 'agent' && l.outcome, l.from === 'agent' && l.text]))
      .toEqual([['handed_over', HANDED_OVER_MESSAGE], ['question', 'Which colour?']]);
  });

  it('a real crash (a worker killed mid-turn) is unchanged: `crashed`, raised once, reported with the lost cost, refundable', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await runAndKillWorker(w, { workerId: 'killed', env: projectEnv({ PROJECT_LEASE_MS: '1500' }), costBeforeSave: 3_000, costAfterSave: 2_000 });
    await waitForLeaseToLapse(w.t.pool, projectId);
    const runner = new ScriptedRunner(w.t.pool, w.sessions).then(() => ({ kind: 'question', text: 'q' }));
    await w.worker({ runner }).runOnce();
    expect((await w.t.pool.query(`select outcome from project_turns where project_id = $1 order by started_at`, [projectId])).rows.map((r) => r.outcome)).toEqual(['crashed', 'question']);
    expect(await crashAlerts(projectId)).toBe(1);
    const [r] = await crashReports(w.t.pool, { projectId });
    expect(r).toMatchObject({ worker: 'killed', lostCostUsdMicros: 2_000, lostMicroCredits: expectedMicroCredits(2_000, COVERS) });
    const refunded = await refundCrash(w.t.pool, { turnId: r.turnId, givenBy: 'team (test)', reason: 'our crash' });
    expect(refunded.entry.microCredits).toBe(expectedMicroCredits(2_000, COVERS));
  });

  it('the database accepts `handed_over` with nothing lost and still ties the lost columns to `crashed` alone', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const input = await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    if (!input.ok) throw new Error('not sent');
    const turnId = (await w.t.pool.query(
      `insert into project_turns (project_id, creator_id, input_id, fence, worker, runner_input_kind, credit_mark, session_mark) values ($1, $2, $3, 1, 'x', 'idea', 0, 0) returning id`,
      [projectId, creatorId, input.inputId],
    )).rows[0].id;
    await expect(w.t.pool.query(
      `update project_turns set ended_at = now(), outcome = 'handed_over', ours = true, cost_usd_micros = 0, micro_credits = 0, lost_cost_usd_micros = 0, lost_micro_credits = 0 where id = $1`,
      [turnId],
    )).rejects.toMatchObject({ code: '23514' });
    await w.t.pool.query(`update project_turns set ended_at = now(), outcome = 'handed_over', ours = true, cost_usd_micros = 0, micro_credits = 0 where id = $1`, [turnId]);
  });
});

/** A screener that charges as the real one does, counts its requests, and can be held mid-request. */
class HeldScreener implements Screener {
  readonly inner: StandInScreener;
  requests = 0;
  private release: (() => void) | null = null;
  readonly entered: Promise<void>;
  private enter!: () => void;
  constructor(hold: boolean) {
    this.inner = new StandInScreener(w.t.pool);
    this.entered = new Promise((r) => { this.enter = r; });
    if (!hold) this.release = null;
    this.holding = hold;
  }
  private holding: boolean;
  async screen(req: ScreeningRequest): Promise<ScreeningVerdict> {
    this.requests++;
    this.enter();
    if (this.holding) await new Promise<void>((r) => { this.release = r; });
    return this.inner.screen(req);
  }
  go(): void { this.holding = false; this.release?.(); }
}

const sendWith = (screener: Screener, projectId: string, creatorId: string, text: string) =>
  sendInput({ db: w.t.pool, store: w.store, screener, env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'notes', text, wants: 'video' } });

describe('R-9 / REQ-PROD-74: a message refused because the agent is busy is refused before screening, and nothing is charged', () => {
  it('a send while the agent works: refused with the busy note, no screening request, no charge', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'first', wants: 'video' })).toMatchObject({ ok: true }); // queued
    const before = { bal: await balance(w.t.pool, creatorId), entries: await entries(projectId) };
    const s = new HeldScreener(false);
    for (const status of ['queued', 'running'] as const) {
      await w.t.pool.query(
        status === 'running'
          ? `update projects set status = 'running', lease_token = gen_random_uuid(), lease_holder = 'someone', lease_expires_at = now() + interval '1 minute' where id = $1`
          : `select $1::uuid`,
        [projectId],
      );
      const e = await sendWith(s, projectId, creatorId, `while ${status}`).catch((x) => x);
      expect(e).toBeInstanceOf(ProjectsError);
      expect((e as ProjectsError).code).toBe('not_allowed');
      expect(plainForCreator((e as ProjectsError).message)).toBe(true);
    }
    expect(s.requests).toBe(0);
    expect(await balance(w.t.pool, creatorId)).toBe(before.bal);
    expect(await entries(projectId)).toEqual(before.entries);
    expect((await w.t.pool.query(`select count(*)::int as n from project_inputs where project_id = $1`, [projectId])).rows[0].n).toBe(1);
  });

  it('two sends at once (two tabs): the second is refused as busy while the first is being screened, with no screening request and no charge; the first is screened once, charged once and queued', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const before = await balance(w.t.pool, creatorId);
    const first = new HeldScreener(true);
    const second = new HeldScreener(false);
    const p1 = sendWith(first, projectId, creatorId, 'from the first tab');
    await first.entered; // the first is at its screening request now
    const e = await sendWith(second, projectId, creatorId, 'from the second tab').catch((x) => x);
    expect(e).toBeInstanceOf(ProjectsError);
    expect(e).toMatchObject({ code: 'not_allowed', message: BUSY_MESSAGE });
    expect(plainForCreator(BUSY_MESSAGE)).toBe(true);
    expect(second.requests).toBe(0);
    // a remake and a resume wait too
    await expect(requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).rejects.toMatchObject({ code: 'not_allowed', message: BUSY_MESSAGE });
    expect(await balance(w.t.pool, creatorId)).toBe(before); // nothing charged yet for either
    first.go();
    expect(await p1).toMatchObject({ ok: true, status: 'queued' });
    expect(first.requests).toBe(1);
    const es = await entries(projectId);
    expect(es.map((x) => x.kind)).toEqual(['screening']); // one screening, the first's
    expect(await balance(w.t.pool, creatorId)).toBe(before + Number(es[0].m));
    expect((await w.t.pool.query(`select count(*)::int as n from project_inputs where project_id = $1`, [projectId])).rows[0].n).toBe(1);
    // The hold is given back with the queueing.
    expect((await w.t.pool.query(`select sending_input_id, sending_until from projects where id = $1`, [projectId])).rows[0]).toEqual({ sending_input_id: null, sending_until: null });
  });

  it('the hold is given back however screening ends (refused, failed), and lapses by itself after a server died mid-send', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const refused = await sendWith(new StandInScreener(w.t.pool), projectId, creatorId, 'HARMFUL thing');
    expect(refused).toMatchObject({ ok: false, reason: 'refused' });
    const failing: Screener = { screen: async () => { throw new Error('the screening service is away'); } };
    expect(await sendWith(failing, projectId, creatorId, 'a fine thing')).toMatchObject({ ok: false, reason: 'screening_failed' });
    expect((await w.t.pool.query(`select sending_input_id from projects where id = $1`, [projectId])).rows[0].sending_input_id).toBeNull();
    // A send whose server died while screening: the hold is left; it is refused as busy until the hold lapses.
    await w.t.pool.query(`update projects set sending_input_id = gen_random_uuid(), sending_until = now() + interval '1 minute' where id = $1`, [projectId]);
    const s = new HeldScreener(false);
    await expect(sendWith(s, projectId, creatorId, 'again')).rejects.toMatchObject({ code: 'not_allowed', message: BUSY_MESSAGE });
    await w.t.pool.query(`update projects set sending_until = now() - interval '1 second' where id = $1`, [projectId]);
    expect(await sendWith(s, projectId, creatorId, 'again')).toMatchObject({ ok: true });
    expect(s.requests).toBe(1);
  });
});
