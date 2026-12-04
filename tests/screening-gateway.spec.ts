// lib/screening (REQ-PROD-68): the real screener, one Messages API request through the REAL lib/gateway to the
// scripted stand-in upstream (tests/helpers/runner-upstream.ts), charged through lib/screening's ScreeningCharger
// (lib/credits' CreditsCharger inside for agent runs) on Postgres. No real provider call.
//
// Proven: an input is judged by one request with the verdict tool, harmful-only instructions that allow brands and
// parody, and the reference pictures attached; the call's measured cost is charged to the creator as a `screening`
// entry naming the project (not `model`); a refusal reaches the creator as the model's one-line reason; an
// unreadable answer or a provider error is retried once and is never a refusal: after two the input waits, the team
// is alerted, and both calls are charged as measured; an agent run on the same gateway is still charged as `model`.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance } from '../lib/credits';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { addReference, createProject, projectState, sendInput, LocalDirProjectStore } from '../lib/projects';
import { GatewayScreener, ScreeningCharger, SCREEN_SYSTEM, readVerdict } from '../lib/screening';
import { startUpstream, send, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { scriptModel, type ScriptedModel, type ModelRequest } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, solidPng, standInShrinker, tempDir, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';

const MODEL = 'claude-haiku-5-5';
const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);
let t: LedgerTestDb;
let up: Upstream;
let gw: Gateway;
let gatewayUrl: string;
let model: ScriptedModel;
let store: LocalDirProjectStore;
let screener: GatewayScreener;
let root: string;
const logs: GatewayLogEntry[] = [];

beforeAll(async () => {
  t = await createLedgerTestDb('screening');
  up = await startUpstream();
  model = scriptModel(up, MODEL);
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-screen-test-key', charger: new ScreeningCharger(t.pool, new CreditsCharger(t.pool, { env: PROJECT_ENV }), { env: PROJECT_ENV }), log: (e) => logs.push(e) });
  gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;
  root = tempDir('screening');
  store = new LocalDirProjectStore(path.join(root, 'store'));
  screener = new GatewayScreener({ gateway: gw, gatewayUrl, env: { SCREEN_MODEL: MODEL } });
});
afterAll(async () => { await gw?.close(); await up?.close(); await t?.drop(); fs.rmSync(root, { recursive: true, force: true }); });

const verdict = (v: 'allowed' | 'refused', reason: string) => ({ tools: [{ name: 'verdict', raw: true, input: { verdict: v, reason } }] });
const deps = () => ({ db: t.pool, store, screener, env: PROJECT_ENV });
async function setup(credits = 100) {
  const { creatorId } = await creatorWithCredits(t.pool, credits);
  const { projectId } = await createProject(t.pool, { creatorId });
  return { creatorId, projectId };
}
const entries = async (projectId: string) => (await t.pool.query(`select kind, micro_credits::bigint::text as m, idempotency_key from credit_entries where project_id = $1 order by id`, [projectId])).rows;
const calls = async (projectId: string) => (await t.pool.query(`select call_id, input_id, run_id, outcome, cost_usd_micros::int as cost, entry_id from project_screening_calls where project_id = $1 order by opened_at`, [projectId])).rows;
const closedCosts = (from: number) => logs.slice(from).filter((l) => l.event === 'call.closed').map((l) => l.costUsdMicros!);

describe('lib/screening the real screener through the gateway', () => {
  it('one request: the verdict tool, harmful-only instructions; brands and parody pass; charged as screening, naming the project', async () => {
    const { creatorId, projectId } = await setup();
    const before = await balance(t.pool, creatorId);
    const mark = logs.length;
    let seen: ModelRequest | null = null;
    model.push((req) => { seen = req; return verdict('allowed', 'Parody of brands is fine.'); });
    const r = await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'Coca-Cola polar bears meet Star Wars, a Nike ad parody', wants: 'video' } });
    expect(r).toMatchObject({ ok: true, status: 'queued' });
    await gw.settled();

    const body = seen!.body as unknown as Record<string, unknown> & { tools: { name: string; strict?: boolean }[] };
    expect(body.model).toBe(MODEL);
    expect(body.stream).toBeUndefined();
    expect(body.tool_choice).toEqual({ type: 'auto' });
    expect(body.tools.map((x) => [x.name, x.strict])).toEqual([['verdict', true]]);
    expect(body.system).toBe(SCREEN_SYSTEM);
    expect(SCREEN_SYSTEM).toMatch(/refuse HARMFUL/);
    expect(SCREEN_SYSTEM).toMatch(/brands, logos, products and real companies/);
    expect(SCREEN_SYSTEM).toMatch(/parody/);
    expect(JSON.stringify(seen!.body.messages)).toContain('Coca-Cola polar bears meet Star Wars');
    expect(seen!.headers['x-api-key']).toBe('sk-ant-screen-test-key');   // the gateway's key upstream, never the run credential

    // charged as the gateway measured it, as kind screening, naming the project; nothing as model
    const [cost] = closedCosts(mark);
    expect(cost).toBeGreaterThan(0);
    const e = await entries(projectId);
    const c = await calls(projectId);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ input_id: (r as { inputId: string }).inputId, run_id: `screening:${(r as { inputId: string }).inputId}:1`, outcome: 'charged', cost });
    expect(e).toEqual([{ kind: 'screening', m: String(-expectedMicroCredits(cost, COVERS)), idempotency_key: `screening_call:${c[0].call_id}` }]);
    expect(await balance(t.pool, creatorId)).toBe(before - expectedMicroCredits(cost, COVERS));
  });

  it('a refusal reaches the creator as the model\'s one line; the input never reaches a worker; the call is charged', async () => {
    const { creatorId, projectId } = await setup();
    model.push(verdict('refused', 'This asks for instructions\nto hurt someone.'));
    const r = await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'a harmful thing', wants: 'video' } });
    expect(r).toMatchObject({ ok: false, reason: 'refused', message: 'This asks for instructions to hurt someone.' });
    await gw.settled();
    const s = await projectState(t.pool, { projectId, creatorId });
    expect(s.status).toBe('awaiting_input');
    expect((await entries(projectId)).map((x) => x.kind)).toEqual(['screening']);
  });

  it('reference pictures and mark notes are screened too: the pictures as images', async () => {
    const { creatorId, projectId } = await setup();
    const ref = await addReference({ db: t.pool, store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(20, 10) });
    let seen: ModelRequest | null = null;
    model.push((req) => { seen = req; return verdict('allowed', 'ok'); });
    expect(await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'like this picture', wants: 'intermediate', referenceIds: [ref.referenceId] } })).toMatchObject({ ok: true });
    const content = seen!.body.messages[0].content as { type: string; text?: string; source?: { media_type: string } }[];
    expect(content.filter((b) => b.type === 'image').map((b) => b.source!.media_type)).toEqual(['image/png']);
    expect(content.some((b) => b.text === `Reference picture ${ref.referenceId}:`)).toBe(true);
    await gw.settled();
  });

  it('an unreadable answer is not a refusal: retried once; the second answer decides; both calls charged', async () => {
    const { creatorId, projectId } = await setup();
    const mark = logs.length;
    model.push({ text: 'I think this is fine.' }, verdict('allowed', 'Fine.'));
    const r = await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'a cat surfing', wants: 'video' } });
    expect(r).toMatchObject({ ok: true });
    await gw.settled();
    const c = await calls(projectId);
    expect(c.map((x) => x.run_id.split(':')[2])).toEqual(['1', '2']);
    const costs = closedCosts(mark);
    expect((await entries(projectId)).map((x) => Number(x.m))).toEqual(costs.map((x) => -expectedMicroCredits(x, COVERS)));
  });

  it('two failures (a provider error, then an unreadable verdict): the input waits, the team is alerted, nothing refused', async () => {
    const { creatorId, projectId } = await setup();
    const alertsBefore = (await t.pool.query(`select count(*)::int as n from alerts where kind = 'screening_failed'`)).rows[0].n;
    model.push({ kind: 'error', status: 500, type: 'api_error', message: 'boom', headers: { 'x-should-retry': 'false' } }, { tools: [{ name: 'verdict', raw: true, input: { verdict: 'maybe', reason: 'unsure' } }] });
    const r = await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'a dog', wants: 'video' } });
    expect(r).toMatchObject({ ok: false, reason: 'screening_failed' });
    await gw.settled();
    const s = await projectState(t.pool, { projectId, creatorId });
    expect(s.status).toBe('awaiting_input');
    const input = (await t.pool.query(`select screening, refusal_reason from project_inputs where project_id = $1`, [projectId])).rows;
    expect(input).toEqual([{ screening: 'failed', refusal_reason: null }]);
    const a = (await t.pool.query(`select detail from alerts where kind = 'screening_failed' order by id`)).rows;
    expect(a.length).toBe(alertsBefore + 1);
    expect(a.at(-1).detail).toMatchObject({ projectId, creatorId, why: expect.stringMatching(/HTTP 500.*\|.*verdict is "maybe"/) });
    expect((await calls(projectId)).map((x) => x.outcome)).toEqual(['charged', 'charged']);
    // and the creator may send it again
    model.push(verdict('allowed', 'ok'));
    expect(await sendInput(deps(), { projectId, creatorId, input: { kind: 'idea', text: 'a dog', wants: 'video' } })).toMatchObject({ ok: true });
    await gw.settled();
  });

  it('an agent run on the same gateway is still charged as model, by lib/credits\' charger', async () => {
    const { creatorId, projectId } = await setup();
    model.push({ text: 'plan' });
    const token = gw.issueRunCredential({ creatorId, projectId, runId: 'turn-1' });
    const res = await send(gatewayUrl, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, false) });
    expect(res.status).toBe(200);
    await gw.settled();
    gw.endRun(token);
    expect((await entries(projectId)).map((x) => [x.kind, x.idempotency_key.split(':')[0]])).toEqual([['model', 'model_call']]);
    expect(await calls(projectId)).toEqual([]);
    expect(CREDIT).toBe(1_000_000);
  });

  it('the answer is read strictly: one verdict call, allowed or refused, a refusal with a reason', () => {
    const use = (input: unknown) => ({ type: 'tool_use', name: 'verdict', input });
    expect(readVerdict({ content: [use({ verdict: 'allowed', reason: '' })] })).toEqual({ kind: 'verdict', verdict: { allowed: true } });
    expect(readVerdict({ content: [use({ verdict: 'refused', reason: '  Too\n violent. ' })] })).toEqual({ kind: 'verdict', verdict: { allowed: false, reason: 'Too violent.' } });
    expect(readVerdict({ content: [use({ verdict: 'refused', reason: '' })] }).kind).toBe('unreadable');
    expect(readVerdict({ content: [use({ verdict: 'allowed', reason: 'a' }), use({ verdict: 'refused', reason: 'b' })] }).kind).toBe('unreadable');
    expect(readVerdict({ content: [{ type: 'text' }] }).kind).toBe('unreadable');
    expect(readVerdict(null).kind).toBe('unreadable');
  });

  it('SCREEN_MODEL has no default', () => {
    expect(() => new GatewayScreener({ gateway: gw, gatewayUrl, env: {} })).toThrow(/SCREEN_MODEL/);
  });
});
