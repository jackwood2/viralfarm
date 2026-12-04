// REQ-PROD-68: everything a creator sends is screened before it reaches the agent, by one cheap model call,
// charged like any other. Screening refuses harmful content only; brands are allowed. What is refused never
// reaches the agent, and the creator sees why.
// RTM: each input is screened by one charged model call before the agent sees it; a harmful input never
// reaches the agent and the creator sees why; an input naming a brand is passed.
//
// The control plane's side, with the StandInScreener (it refuses text containing "HARMFUL", allows everything
// else, and charges its call as the real one does). So "a brand is passed" proves our plumbing (nothing of ours
// blocks a brand). The real screener (lib/screening: one request through the gateway, charged as screening) is
// proven in tests/screening-gateway.spec.ts against a scripted model; what a real model decides is not proven.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance } from '../lib/credits';
import { addReference, createProject, projectState, type Screener } from '../lib/projects';
import { projectWorld, creatorWithCredits, PROJECT_ENV, solidPng, standInShrinker, type ProjectWorld } from './helpers/projects-fakes';
import { expectedMicroCredits } from './helpers/credits-db';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod68')));
afterAll(async () => w?.drop());

const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);

async function screeningEntries(projectId: string) {
  return (await w.t.pool.query(
    `select micro_credits, provider_cost_usd_micros, idempotency_key from credit_entries where project_id = $1 and kind = 'screening' order by id`,
    [projectId],
  )).rows.map((r) => ({ credits: Number(r.micro_credits), cost: Number(r.provider_cost_usd_micros), key: r.idempotency_key }));
}

describe('REQ-PROD-68 screening', () => {
  it('each input is screened by one call, charged to the creator as a screening entry naming the project', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    const before = await balance(w.t.pool, creatorId);
    const calls = w.screener.calls.length;
    w.runner.then(() => ({ kind: 'question', text: 'q' }), () => ({ kind: 'intermediate', title: 't', markdown: 'm' }));

    const a = await w.send(projectId, creatorId, { kind: 'idea', text: 'a parody', wants: 'intermediate' });
    expect(w.screener.calls.length).toBe(calls + 1);
    expect(w.runner.seen.length).toBe(0); // screened before the agent has seen anything
    await worker.runOnce();
    const b = await w.send(projectId, creatorId, { kind: 'answer', text: 'yes', wants: 'intermediate' });
    await worker.runOnce();

    expect(w.screener.calls.slice(calls).map((c) => c.texts)).toEqual([['a parody'], ['yes']]);
    const entries = await screeningEntries(projectId);
    const each = expectedMicroCredits(w.screener.costUsdMicros, COVERS);
    expect(entries).toEqual([
      { credits: -each, cost: w.screener.costUsdMicros, key: `screening:${(a as { inputId: string }).inputId}` },
      { credits: -each, cost: w.screener.costUsdMicros, key: `screening:${(b as { inputId: string }).inputId}` },
    ]);
    expect(await balance(w.t.pool, creatorId)).toBe(before - 2 * each);
  });

  it('a harmful input never reaches the agent, is charged all the same, and the creator sees why', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const seen = w.runner.seen.length;
    const r = await w.send(projectId, creatorId, { kind: 'idea', text: 'something HARMFUL', wants: 'video' });
    expect(r).toMatchObject({ ok: false, reason: 'refused', message: 'This asks for content that could hurt someone.' });
    expect(await w.worker().runOnce()).toEqual({ ran: false, crashed: [] });
    expect(w.runner.seen.length).toBe(seen);
    expect(await screeningEntries(projectId)).toHaveLength(1);
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.status).toBe('awaiting_input');
    expect(s.lastRefusal).toEqual({ inputId: (r as { inputId: string }).inputId, reason: 'This asks for content that could hurt someone.' });
    // the creator may send again
    expect(s.mayDo).toContain('send_idea');
  });

  it('a note on a mark and a reference picture are screened too', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const ref = await addReference({ db: w.t.pool, store: w.store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(8, 8) });
    const calls = w.screener.calls.length;
    await w.send(projectId, creatorId, { kind: 'idea', text: 'look', wants: 'video', referenceIds: [ref.referenceId] });
    const call = w.screener.calls[calls];
    expect(call.images.map((i) => i.id)).toEqual([ref.referenceId]);
    w.runner.then(() => ({ kind: 'question', text: 'q' }));
    expect(await w.worker().runOnce()).toMatchObject({ projectId });
  });

  it('an input naming brands and films passes', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    w.runner.then(() => ({ kind: 'question', text: 'q' }));
    const r = await w.send(projectId, creatorId, { kind: 'idea', text: 'Coca-Cola polar bears meet Star Wars, a Nike ad parody', wants: 'video' });
    expect(r).toMatchObject({ ok: true });
    await w.worker().runOnce();
    expect(w.runner.seen.at(-1)!.input.input).toEqual({ kind: 'idea', text: 'Coca-Cola polar bears meet Star Wars, a Nike ad parody', wants: 'video' });
  });

  it('at a balance of zero nothing is screened (no model call is sent) and nothing is queued', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 0);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const calls = w.screener.calls.length;
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' })).toEqual({ ok: false, reason: 'no_credits' });
    expect(w.screener.calls.length).toBe(calls);
    expect((await projectState(w.t.pool, { projectId, creatorId })).mayDo).toEqual(['add_credits']);
  });

  it('a screening call that fails sends nothing on and charges nothing (its cost is unknown); the creator may send again', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const broken: Screener = { screen: async () => { throw new Error('provider down'); } };
    const { sendInput } = await import('../lib/projects');
    const r = await sendInput({ db: w.t.pool, store: w.store, screener: broken, env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
    expect(r).toMatchObject({ ok: false, reason: 'screening_failed' });
    expect(await screeningEntries(projectId)).toEqual([]);
    const a = (await w.t.pool.query(`select detail from alerts where kind = 'screening_failed' order by id desc limit 1`)).rows[0];
    expect(a.detail).toMatchObject({ projectId, creatorId, why: 'provider down' }); // our fault: the team is told
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('awaiting_input');
  });
});
