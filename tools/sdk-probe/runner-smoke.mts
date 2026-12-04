// Smoke run: lib/runner's real agent, on a REAL model (claude-haiku-5-5) through lib/gateway to the real Anthropic API,
// for one turn: an idea in, and the turn should end with a question or a plan (stand-in renderer, voice and viewer).
// Shows that a real model follows lib/runner/instructions.md and ends a turn properly. Findings:
// docs/research/runner-smoke-2026-12-04.md.
//
// THIS SPENDS REAL MONEY. It refuses to start without --spend-limit <usd> (at most 0.30). It shares
// tools/sdk-probe/probe.mts's spend ledger (out/ledger.json): a run is refused unless 0.02 USD of headroom remains under
// the limit counting EVERY run in the ledger, and the gateway's Charger refuses further calls once the ledger plus this
// run reaches the limit. Every paid call's cost is the gateway's own measured figure (closeCall); an abandoned call is
// counted at 0.01 USD. More than 12 model requests in the turn is treated as a loop: the turn is aborted.
//
// The provider key is read from .env inside this process, kept out of process.env and handed ONLY to the gateway; the
// agent's environment is checked not to hold it before the SDK starts (the runner's onAgentEnvironment). Nothing
// written or printed holds the key (checked before each write).
//
//   npx tsx tools/sdk-probe/runner-smoke.mts --spend-limit 0.30
//
// Raw records go to tools/sdk-probe/out/ (git-ignored): they hold local paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGateway, type Charger, type ReportedUsage } from '../../lib/gateway';
import { createSdkRunner, MemorySessionRecordStore, StandInRenderer, StandInViewer, StandInVoice, type RunTurnResult } from '../../lib/runner';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(HERE, 'out');
const LEDGER = path.join(OUT, 'ledger.json');
const MODEL = 'claude-haiku-5-5';
const ABSOLUTE_MAX_USD = 0.3;
const RUN_HEADROOM_MICROS = 20_000;
const MAX_MODEL_REQUESTS = 12;
const IDEA = 'A 20-second video: a tabby cat leaps over the Eiffel Tower at sunset. Show me a short plan first, before making anything.';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1] ?? '');
const limitUsd = Number(args.get('spend-limit'));
if (!args.has('spend-limit') || !Number.isFinite(limitUsd) || limitUsd <= 0 || limitUsd > ABSOLUTE_MAX_USD) {
  console.error(`refusing to start: pass --spend-limit <usd>, above 0 and at most ${ABSOLUTE_MAX_USD}`);
  process.exit(2);
}
const LIMIT_MICROS = Math.round(limitUsd * 1e6);
interface Ledger { spentMicros: number; paidCalls: number; estimatedMicros: number; runs: { at: string; scenario: string; micros: number; paidCalls: number }[] }
fs.mkdirSync(OUT, { recursive: true });
const ledger: Ledger = fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : { spentMicros: 0, paidCalls: 0, estimatedMicros: 0, runs: [] };
const usd = (m: number) => `USD ${(m / 1e6).toFixed(6)}`;
if (ledger.spentMicros + RUN_HEADROOM_MICROS > LIMIT_MICROS) {
  console.error(`refusing to start: the ledger holds ${usd(ledger.spentMicros)} of the ${usd(LIMIT_MICROS)} limit (needs ${usd(RUN_HEADROOM_MICROS)} headroom)`);
  process.exit(3);
}

// The key: read here, never in process.env, never printed or written.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
const KEY = (() => {
  const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*ANTHROPIC_API_KEY\s*=/.test(l));
  const v = line?.replace(/^\s*ANTHROPIC_API_KEY\s*=\s*/, '').trim().replace(/^["']|["']$/g, '');
  if (!v) { console.error('no ANTHROPIC_API_KEY in .env'); process.exit(4); }
  return v;
})();
const scrub = (s: string) => { if (s.includes(KEY)) throw new Error('the provider key appeared in output; refusing to write it'); return s; };
const log = (...a: unknown[]) => console.log(scrub(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')));

// The Charger: the gateway's measured cost of every call, and the spend guard.
let runMicros = 0;
let paidCalls = 0;
let estimatedMicros = 0;
const calls: { callId: string; costUsdMicros: number; usage: ReportedUsage; confirmed: boolean }[] = [];
const turnAbort = new AbortController();
const charger: Charger = {
  async canSpend() {
    if (ledger.spentMicros + runMicros >= LIMIT_MICROS) { log('  [guard] spend limit reached: refusing the call'); return false; }
    return true;
  },
  async openCall(c) {
    paidCalls += 1;
    if (paidCalls > MAX_MODEL_REQUESTS) { log(`!! ${paidCalls} model requests in one turn: treating it as a loop and aborting`); turnAbort.abort('loop guard'); }
  },
  async closeCall(c) {
    runMicros += c.costUsdMicros;
    calls.push({ callId: c.callId.slice(0, 8), costUsdMicros: c.costUsdMicros, usage: c.usage, confirmed: c.confirmed });
    log(`  [gateway] call ${calls.length}: in ${c.usage.inputTokens}, out ${c.usage.outputTokens}, cache read ${c.usage.cacheReadInputTokens}, cache write 5m ${c.usage.cacheWrite5mInputTokens} / 1h ${c.usage.cacheWrite1hInputTokens}: ${usd(c.costUsdMicros)}; run ${usd(runMicros)}`);
  },
  async abandonCall(c) {
    const est = c.measured?.costUsdMicros ?? 10_000;
    runMicros += est; estimatedMicros += est;
    log(`  [gateway] call abandoned (${c.reason}); counted at ${usd(est)}`);
  },
};

const gateway = createGateway({ upstreamBaseUrl: 'https://api.anthropic.com', providerApiKey: KEY, charger });
await gateway.listen(0, '127.0.0.1');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-smoke-'));
const workspace = path.join(work, 'project');
const scratch = path.join(work, 'scratch');
fs.mkdirSync(workspace); fs.mkdirSync(scratch);
const messages: unknown[] = [];
const toolUses: { name: string; input: unknown }[] = [];
let envChecked = false;
const runner = createSdkRunner({
  gateway,
  sessions: new MemorySessionRecordStore(),
  tools: { renderer: new StandInRenderer(), voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: async () => 250_000_000 },
  settings: { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '20', AGENT_EFFORT: 'low', AGENT_MAX_TURNS: '8', AGENT_MAX_OUTPUT_TOKENS: '4000' },
  baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  scratchDir: scratch,
  onAgentEnvironment: (env) => {
    for (const [k, v] of Object.entries(env)) if (v.includes(KEY)) throw new Error(`the agent's environment holds the provider key in ${k}; refusing to start`);
    if (!env.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY === KEY) throw new Error('the agent has no run credential');
    if (!env.ANTHROPIC_BASE_URL?.startsWith('http://127.0.0.1:')) throw new Error('the agent is not pointed at the local gateway');
    if (Object.values(process.env).some((v) => v?.includes(KEY))) throw new Error('process.env holds the key');
    envChecked = true;
  },
  onMessage: (m) => {
    messages.push(m);
    const content = (m as { message?: { content?: unknown } }).message?.content;
    if (m.type === 'assistant' && Array.isArray(content)) for (const b of content as { type: string; name?: string; input?: unknown }[]) if (b.type === 'tool_use') toolUses.push({ name: String(b.name).replace(/^mcp__viralfarm__/, ''), input: b.input });
  },
  log: (e) => log(`  [runner] ${e.level} ${e.event}${e.detail ? `: ${e.detail}` : ''}`),
});

log(`smoke: ${MODEL}; the ledger holds ${usd(ledger.spentMicros)} of the ${usd(LIMIT_MICROS)} limit`);
const t0 = Date.now();
let result: RunTurnResult | null = null;
try {
  result = await runner.runTurn({
    projectId: 'smoke-project', creatorId: 'smoke-creator', turnId: 'smoke-turn-1', sessionId: null,
    input: { kind: 'idea', text: IDEA, wants: 'video' }, recap: null, marked: null, workspaceDir: workspace, references: [], signal: turnAbort.signal,
  }, { onSavePoint: async (l) => log(`  [save] ${l}`), onToolOutput: async (o) => log(`  [made] ${o.kind} ${o.path}`) });
} finally {
  await gateway.settled();
  await gateway.close();
}
const ms = Date.now() - t0;
ledger.spentMicros += runMicros;
ledger.paidCalls += paidCalls;
ledger.estimatedMicros += estimatedMicros;
ledger.runs.push({ at: new Date().toISOString(), scenario: 'runner-smoke', micros: runMicros, paidCalls });
fs.writeFileSync(LEDGER, scrub(JSON.stringify(ledger, null, 2)));
const resultMsg = messages.find((m) => (m as { type: string }).type === 'result') as Record<string, unknown> | undefined;
const record = {
  at: new Date().toISOString(), model: MODEL, idea: IDEA, envChecked, ms, outcome: result?.outcome, savePoints: result?.savePoints,
  toolUses, calls, runMicros, estimatedMicros, paidCalls,
  sdk: resultMsg ? { total_cost_usd: resultMsg.total_cost_usd, num_turns: resultMsg.num_turns, terminal_reason: resultMsg.terminal_reason, modelUsage: resultMsg.modelUsage } : null,
  files: fs.readdirSync(workspace),
};
const file = path.join(OUT, `${new Date().toISOString().replace(/[:.]/g, '-')}-runner-smoke.json`);
fs.writeFileSync(file, scrub(JSON.stringify(record, null, 2).split(work).join('<work>').split(ROOT).join('<repo>')));
fs.rmSync(work, { recursive: true, force: true });
log(`outcome: ${JSON.stringify(result?.outcome)}`);
log(`tools called: ${toolUses.map((t) => t.name).join(', ') || '(none)'}`);
log(`this run: ${paidCalls} model call(s), ${usd(runMicros)} (estimated part ${usd(estimatedMicros)}), ${ms} ms; ledger now ${usd(ledger.spentMicros)} of ${usd(LIMIT_MICROS)}`);
log(`record: ${path.relative(ROOT, file)}`);
process.exit(0);
