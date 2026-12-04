// Probe: the real Agent SDK (@anthropic-ai/claude-agent-sdk) pointed at lib/gateway, which forwards to the real
// Anthropic API. Measures what the documentation does not state (docs/evidence/agent-sdk.md, "Not found"), for
// REQ-TECH-69 to 73. Findings: docs/research/agent-sdk-gateway-probe-2026-12-04.md.
//
// THIS SPENDS REAL MONEY. It refuses to start without --spend-limit <usd> (at most 0.50). Every paid call's cost is
// the gateway's own measured figure (the Charger's closeCall); a call the gateway leaves unconfirmed is counted at an
// estimate from its usage (or 0.01 USD if none). The running total is kept in out/ledger.json across runs; a run is
// refused once the total would reach the limit, and the in-memory Charger refuses further calls past it.
//
// The provider key is read from .env inside this process, kept out of process.env, and handed ONLY to the gateway.
// The SDK's process gets the gateway's run credential instead (gateway.agentEnvironment); the script asserts that
// no variable of that environment holds the key. Nothing written or printed holds the key (checked before each write).
//
//   npx tsx tools/sdk-probe/probe.mts --spend-limit 0.40 --scenario baseline
//   npx tsx tools/sdk-probe/probe.mts --spend-limit 0.40 --scenario direct            (non-streamed + streamed fetch)
//   npx tsx tools/sdk-probe/probe.mts --spend-limit 0.40 --scenario refuse --refusal 402|400|403|429|529 [--retry-header none]
//   npx tsx tools/sdk-probe/probe.mts --spend-limit 0.40 --scenario midrun [--refusal 402]
//   npx tsx tools/sdk-probe/probe.mts --spend-limit 0.40 --scenario resume --session <id>
//
// Options: --title <text> sets Options.title (skips the automatic title request); --quiet-traffic 1 sets
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 in the SDK's environment.
//
// Raw records go to tools/sdk-probe/out/ (git-ignored): they hold local paths; the research note quotes only facts.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { createGateway, CREDIT_REFUSAL_MARKER, defaultCreditRefusal, type Charger, type CreditRefusal, type ReportedUsage } from '../../lib/gateway';
import { costUsdMicros } from '../../lib/gateway/usage';
import { loadPriceTable } from '../../lib/agent/prices';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(HERE, 'out');
const LEDGER = path.join(OUT, 'ledger.json');
const MODEL = 'claude-haiku-5-5';
const SYSTEM = 'You are a terse assistant that answers in as few words as possible.';
const ABSOLUTE_MAX_USD = 0.5;
const RUN_HEADROOM_MICROS = 20_000; // a run is not started unless 0.02 USD of headroom remains
const MAX_GATEWAY_REQUESTS_PER_RUN = 20; // past this, treat as a retry loop and abort
const BIG = 1_000_000_000; // a "rich" balance, micros

// ---------------------------------------------------------------------------------------------
// Arguments and the spend ledger
// ---------------------------------------------------------------------------------------------
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1] ?? '');
const limitUsd = Number(args.get('spend-limit'));
if (!args.has('spend-limit') || !Number.isFinite(limitUsd) || limitUsd <= 0 || limitUsd > ABSOLUTE_MAX_USD) {
  console.error(`refusing to start: pass --spend-limit <usd>, above 0 and at most ${ABSOLUTE_MAX_USD}`);
  process.exit(2);
}
const LIMIT_MICROS = Math.round(limitUsd * 1e6);
const scenario = args.get('scenario') ?? '';
const timeoutMs = Number(args.get('timeout-ms') ?? (scenario === 'refuse' ? 60_000 : 120_000));

interface Ledger { spentMicros: number; paidCalls: number; estimatedMicros: number; runs: { at: string; scenario: string; micros: number; paidCalls: number }[] }
fs.mkdirSync(OUT, { recursive: true });
const ledger: Ledger = fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : { spentMicros: 0, paidCalls: 0, estimatedMicros: 0, runs: [] };
if (ledger.spentMicros + RUN_HEADROOM_MICROS > LIMIT_MICROS) {
  console.error(`refusing to start: spent ${usd(ledger.spentMicros)} of the ${usd(LIMIT_MICROS)} limit (needs ${usd(RUN_HEADROOM_MICROS)} headroom)`);
  process.exit(3);
}
function usd(m: number) { return `USD ${(m / 1e6).toFixed(6)}`; }

// ---------------------------------------------------------------------------------------------
// The key: read here, never in process.env, never printed or written
// ---------------------------------------------------------------------------------------------
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
const KEY = (() => {
  const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s*ANTHROPIC_API_KEY\s*=/.test(l));
  const v = line?.replace(/^\s*ANTHROPIC_API_KEY\s*=\s*/, '').trim().replace(/^["']|["']$/g, '');
  if (!v) { console.error('no ANTHROPIC_API_KEY in .env'); process.exit(4); }
  return v;
})();
const scrub = (s: string) => {
  if (s.includes(KEY)) throw new Error('the provider key appeared in output; refusing to write it');
  return s;
};
const log = (...a: unknown[]) => console.log(scrub(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')));

// ---------------------------------------------------------------------------------------------
// In-memory Charger with a settable balance, and the spend guard
// ---------------------------------------------------------------------------------------------
type Ev = { t: number; kind: string; [k: string]: unknown };
const t0 = Date.now();
const now = () => Date.now() - t0;
const chargerEvents: Ev[] = [];
let runMicros = 0;
let runPaidCalls = 0;
let runEstimatedMicros = 0;
let balance = BIG;
let afterFirstClose: (() => void) | null = null;
const opened = new Map<string, { model: string }>();
const charger: Charger = {
  async canSpend() {
    if (ledger.spentMicros + runMicros >= LIMIT_MICROS) { chargerEvents.push({ t: now(), kind: 'guard.refused', reason: 'spend limit' }); return false; }
    chargerEvents.push({ t: now(), kind: 'canSpend', balance, answer: balance > 0 });
    return balance > 0;
  },
  async openCall(c) { opened.set(c.callId, { model: c.model }); runPaidCalls += 1; chargerEvents.push({ t: now(), kind: 'open', callId: c.callId.slice(0, 8), model: c.model }); },
  async closeCall(c) {
    balance -= c.costUsdMicros;
    runMicros += c.costUsdMicros;
    chargerEvents.push({ t: now(), kind: 'close', callId: c.callId.slice(0, 8), costUsdMicros: c.costUsdMicros, usage: c.usage, providerRequestId: c.providerRequestId ? c.providerRequestId.slice(0, 12) + '…' : null });
    log(`  [gateway] closeCall ${c.callId.slice(0, 8)} cost ${usd(c.costUsdMicros)}; run total ${usd(runMicros)}; all runs ${usd(ledger.spentMicros + runMicros)}`);
    if (afterFirstClose && c.costUsdMicros > 0) { const f = afterFirstClose; afterFirstClose = null; f(); }
  },
  async abandonCall(c) {
    chargerEvents.push({ t: now(), kind: 'abandon', callId: c.callId.slice(0, 8), reason: c.reason });
    log(`  [gateway] abandonCall ${c.callId.slice(0, 8)}: ${c.reason}`);
    pendingAbandons.push(c.callId);
  },
};
const pendingAbandons: string[] = [];

// ---------------------------------------------------------------------------------------------
// Refusal forms (the gateway's creditRefusal option)
// ---------------------------------------------------------------------------------------------
const refusalForms: Record<string, () => CreditRefusal> = {
  '402': defaultCreditRefusal,
  '400': () => errorForm(400, 'invalid_request_error', {}),
  '403': () => errorForm(403, 'permission_error', {}),
  '429': () => errorForm(429, 'rate_limit_error', { 'retry-after': '3600' }),
  '529': () => errorForm(529, 'overloaded_error', {}),
};
function errorForm(status: number, type: string, extra: Record<string, string>): CreditRefusal {
  return { status, headers: { 'content-type': 'application/json', 'x-should-retry': 'false', ...extra }, body: JSON.stringify({ type: 'error', error: { type, message: CREDIT_REFUSAL_MARKER } }) };
}
const refusalName = args.get('refusal') ?? '402';
if (!refusalForms[refusalName]) { console.error(`unknown --refusal ${refusalName}`); process.exit(2); }

// ---------------------------------------------------------------------------------------------
// The gateway, mounted behind a recording front server (lib/gateway is not changed)
// ---------------------------------------------------------------------------------------------
interface ReqRecord {
  t: number; method: string; url: string; headerNames: string[];
  anthropicVersion: string | null; anthropicBeta: string | null; sessionId: string | null; agentId: string | null; userAgent: string | null;
  credential: { xApiKey: boolean; authorization: boolean; equalsRunToken: boolean };
  body: Record<string, unknown> | null;
  status?: number; ms?: number; replyHeaders?: Record<string, string>; replyError?: unknown;
  usageNonStream?: unknown; usageMessageStart?: unknown; usageMessageDeltas?: unknown[]; sseEventCounts?: Record<string, number>; replyModel?: unknown; stopReason?: unknown;
}
const requests: ReqRecord[] = [];
let runToken = '';
let abortForLoop: (() => void) | null = null;

const front = http.createServer((req, res) => {
  const raw = req.rawHeaders;
  const get = (n: string) => { for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === n) return raw[i + 1]; return null; };
  const xk = get('x-api-key');
  const au = get('authorization');
  const presented = xk ?? (au ? au.replace(/^bearer\s+/i, '') : null);
  const rec: ReqRecord = {
    t: now(), method: req.method ?? '', url: req.url ?? '',
    headerNames: raw.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase()),
    anthropicVersion: get('anthropic-version'), anthropicBeta: get('anthropic-beta'),
    sessionId: get('x-claude-code-session-id'), agentId: get('x-claude-code-agent-id'), userAgent: get('user-agent'),
    credential: { xApiKey: xk !== null, authorization: au !== null, equalsRunToken: presented === runToken },
    body: null,
  };
  requests.push(rec);
  if (requests.length > MAX_GATEWAY_REQUESTS_PER_RUN && abortForLoop) { log(`!! ${requests.length} requests in one run: aborting (retry-loop guard)`); abortForLoop(); }
  // Peek at the body without consuming it for the gateway: buffer and replay.
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sys = b.system;
      rec.body = {
        model: b.model, stream: b.stream, max_tokens: b.max_tokens, thinking: b.thinking, output_config: b.output_config, context_management: b.context_management ? 'present' : undefined,
        messages: Array.isArray(b.messages) ? b.messages.length : b.messages,
        tools: Array.isArray(b.tools) ? b.tools.map((x: { name?: string; type?: string }) => x.name ?? x.type) : b.tools,
        systemBlocks: Array.isArray(sys) ? sys.length : typeof sys, systemChars: Array.isArray(sys) ? sys.reduce((n: number, s: { text?: string }) => n + (s.text?.length ?? 0), 0) : (typeof sys === 'string' ? sys.length : 0),
        cacheControlBlocks: JSON.stringify(b).split('"cache_control"').length - 1,
        metadata: b.metadata ? Object.keys(b.metadata) : undefined,
        topLevelKeys: Object.keys(b),
      };
    } catch { rec.body = { unparsed: true }; }
  });
  // Tap the reply.
  const replyChunks: Buffer[] = [];
  const ow = res.write.bind(res);
  const oe = res.end.bind(res);
  const owh = res.writeHead.bind(res);
  (res as any).writeHead = (status: number, ...rest: unknown[]) => {
    rec.status = status;
    const hdrs = rest.find((r) => r && typeof r === 'object') as Record<string, string> | string[] | undefined;
    const pick: Record<string, string> = {};
    const want = ['content-type', 'x-should-retry', 'retry-after', 'request-id', 'anthropic-organization-id'];
    if (Array.isArray(hdrs)) { for (let i = 0; i < hdrs.length; i += 2) if (want.includes(hdrs[i].toLowerCase())) pick[hdrs[i].toLowerCase()] = String(hdrs[i + 1]); }
    else if (hdrs) for (const [k, v] of Object.entries(hdrs)) if (want.includes(k.toLowerCase())) pick[k.toLowerCase()] = String(v);
    if (pick['request-id']) pick['request-id'] = pick['request-id'].slice(0, 12) + '…';
    if (pick['anthropic-organization-id']) pick['anthropic-organization-id'] = '(present)';
    rec.replyHeaders = pick;
    return owh(status, ...(rest as []));
  };
  (res as any).write = (c: any, ...rest: any[]) => { if (c) replyChunks.push(Buffer.from(c)); return ow(c, ...rest); };
  (res as any).end = (c?: any, ...rest: any[]) => { if (c && typeof c !== 'function') replyChunks.push(Buffer.from(c)); return oe(c, ...rest); };
  res.on('close', () => {
    rec.ms = now() - rec.t;
    const text = Buffer.concat(replyChunks).toString('utf8');
    const ct = rec.replyHeaders?.['content-type'] ?? '';
    if (/event-stream/.test(ct)) {
      const counts: Record<string, number> = {};
      rec.usageMessageDeltas = [];
      for (const block of text.split(/\n\n/)) {
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (!data) continue;
        try {
          const ev = JSON.parse(data);
          counts[ev.type] = (counts[ev.type] ?? 0) + 1;
          if (ev.type === 'message_start') { rec.usageMessageStart = ev.message?.usage; rec.replyModel = ev.message?.model; }
          if (ev.type === 'message_delta') { rec.usageMessageDeltas!.push(ev.usage); rec.stopReason = ev.delta?.stop_reason; }
          if (ev.type === 'error') rec.replyError = ev.error;
        } catch { counts['unparsed'] = (counts['unparsed'] ?? 0) + 1; }
      }
      rec.sseEventCounts = counts;
    } else {
      try {
        const b = JSON.parse(text);
        if (b.usage) { rec.usageNonStream = b.usage; rec.replyModel = b.model; rec.stopReason = b.stop_reason; }
        if (b.error) rec.replyError = b.error;
        if (!b.usage && !b.error) rec.replyError = { bodyKeys: Object.keys(b) };
      } catch { rec.replyError = { nonJson: text.slice(0, 200) }; }
    }
  });
  gateway.handler(req, res);
});
await new Promise<void>((r) => front.listen(0, '127.0.0.1', () => r()));
const frontUrl = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
const gatewayLog: unknown[] = [];
const gateway = createGateway({
  upstreamBaseUrl: 'https://api.anthropic.com',
  providerApiKey: KEY,
  charger,
  publicUrl: frontUrl,
  creditRefusal: () => {
    const r = refusalForms[refusalName]();
    if (args.get('retry-header') === 'none') { const h = { ...r.headers }; delete h['x-should-retry']; return { ...r, headers: h }; }
    return r;
  },
  log: (e) => gatewayLog.push({ t: now(), ...e }),
});

// ---------------------------------------------------------------------------------------------
// The SDK's environment: an isolated home; the run credential, never the key
// ---------------------------------------------------------------------------------------------
const HOME = path.join(OUT, 'home');
const CWD = path.join(OUT, 'work');
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
fs.mkdirSync(CWD, { recursive: true });
runToken = gateway.issueRunCredential({ creatorId: 'probe-creator', projectId: 'probe-project' });
const env = gateway.agentEnvironment(runToken, {
  PATH: process.env.PATH, LANG: 'C.UTF-8', HOME, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ENABLE_TOOL_SEARCH: 'false',
  ...(args.get('quiet-traffic') === '1' ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}),
});
for (const [k, v] of Object.entries(env)) if (v.includes(KEY)) throw new Error(`env ${k} holds the provider key; refusing to start`);
if (env.ANTHROPIC_API_KEY !== runToken || env.ANTHROPIC_AUTH_TOKEN !== undefined || env.ANTHROPIC_BASE_URL !== frontUrl) throw new Error('env is not the gateway environment');
if (Object.values(process.env).some((v) => v?.includes(KEY))) throw new Error('process.env holds the key');

// ---------------------------------------------------------------------------------------------
// Outbound connections of the SDK's processes (point 7): sampled with ss
// ---------------------------------------------------------------------------------------------
const conns = new Map<string, { proc: string; first: number; count: number }>();
const descendants = (): Set<number> => {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  const kids = new Map<number, number[]>();
  for (const l of out.trim().split('\n')) { const [p, pp] = l.trim().split(/\s+/).map(Number); (kids.get(pp) ?? kids.set(pp, []).get(pp)!).push(p); }
  const s = new Set<number>(); const st = [process.pid];
  while (st.length) { const p = st.pop()!; for (const k of kids.get(p) ?? []) if (!s.has(k)) { s.add(k); st.push(k); } }
  return s;
};
const sampler = setInterval(() => {
  try {
    const d = descendants();
    if (!d.size) return;
    const out = execFileSync('ss', ['-tnpH'], { encoding: 'utf8' });
    for (const l of out.split('\n')) {
      const m = /users:\(\("([^"]+)",pid=(\d+)/.exec(l);
      if (!m || !d.has(Number(m[2]))) continue;
      const cols = l.trim().split(/\s+/);
      const peer = cols[4];
      const key = `${m[1]} -> ${peer}`;
      const e = conns.get(key); if (e) e.count++; else conns.set(key, { proc: m[1], first: now(), count: 1 });
    }
  } catch { /* sampling is best effort */ }
}, 200);

// ---------------------------------------------------------------------------------------------
// Running one query
// ---------------------------------------------------------------------------------------------
interface RunResult { messages: unknown[]; threw: string | null; tStart: number; tEnd: number; aborted: string | null }
const sanitize = (v: unknown) => JSON.parse(scrub(JSON.stringify(v ?? null).split(ROOT).join('<repo>').split(HOME).join('<home>')));

async function runQuery(prompt: string, extra: Record<string, unknown>): Promise<RunResult> {
  const ac = new AbortController();
  let aborted: string | null = null;
  abortForLoop = () => { aborted = 'retry-loop guard'; ac.abort(); };
  const timer = setTimeout(() => { aborted = `timeout ${timeoutMs} ms`; ac.abort(); }, timeoutMs);
  const messages: unknown[] = [];
  const stderr: string[] = [];
  const tStart = now();
  let threw: string | null = null;
  try {
    for await (const m of query({
      prompt,
      options: {
        model: MODEL, systemPrompt: SYSTEM, tools: [], settingSources: [], maxTurns: 2, effort: 'low',
        env, cwd: CWD, abortController: ac, strictMcpConfig: true,
        stderr: (d: string) => { if (stderr.length < 200) stderr.push(d.slice(0, 500)); },
        ...(args.get('title') ? { title: args.get('title') } : {}),
        ...extra,
      } as any,
    })) {
      const mm = m as any;
      messages.push({ t: now(), ...sanitize(mm) });
      const tag = mm.type === 'system' ? `system/${mm.subtype}` : mm.type === 'result' ? `result/${mm.subtype}` : mm.type;
      const brief = mm.type === 'assistant' ? ` error=${mm.error ?? '-'} text=${JSON.stringify((mm.message?.content ?? []).map((c: any) => c.text ?? c.type)).slice(0, 160)}`
        : mm.type === 'result' ? ` is_error=${mm.is_error} terminal_reason=${mm.terminal_reason} api_error_status=${mm.api_error_status} cost=${mm.total_cost_usd} turns=${mm.num_turns} result=${JSON.stringify(String(mm.result ?? mm.errors ?? '')).slice(0, 200)}`
        : mm.subtype === 'api_retry' ? ` attempt=${mm.attempt}/${mm.max_retries} delay=${mm.retry_delay_ms} status=${mm.error_status} error=${mm.error}` : '';
      log(`  [sdk ${now()} ms] ${tag}${brief}`);
    }
  } catch (e) {
    threw = scrub(`${(e as Error)?.constructor?.name}: ${String((e as Error)?.message ?? e).slice(0, 500)}`);
    log(`  [sdk ${now()} ms] query() threw: ${threw}`);
  } finally { clearTimeout(timer); abortForLoop = null; }
  const tEnd = now();
  if (stderr.length) messages.push({ t: tEnd, kind: 'stderr', lines: sanitize(stderr) });
  return { messages, threw, tStart, tEnd, aborted };
}

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------
const record: Record<string, unknown> = { title: args.get('title') ?? null, quietTraffic: args.get('quiet-traffic') === '1', scenario, refusal: refusalName, retryHeader: args.get('retry-header') ?? 'false', model: MODEL, startedAt: new Date().toISOString() };
log(`scenario ${scenario}; spent so far ${usd(ledger.spentMicros)} of ${usd(LIMIT_MICROS)}`);

const probeServer = () => createSdkMcpServer({
  name: 'probe', version: '1.0.0', alwaysLoad: true,
  tools: [tool('ping', 'Returns a short code word. Takes no input.', {}, async () => ({ content: [{ type: 'text', text: 'pong-7731' }] }))],
} as any);

if (scenario === 'baseline') {
  balance = BIG;
  record.run = await runQuery('Reply with the single word: ok', {});
} else if (scenario === 'direct') {
  balance = BIG;
  const call = async (stream: boolean) => {
    const r = await fetch(`${frontUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': runToken },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, stream, system: SYSTEM, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] }),
    });
    const text = await r.text();
    return { status: r.status, bytes: text.length };
  };
  record.nonStreamed = await call(false);
  record.streamed = await call(true);
} else if (scenario === 'refuse') {
  balance = 0;
  record.run = await runQuery('Reply with the single word: ok', {});
} else if (scenario === 'midrun') {
  balance = BIG;
  afterFirstClose = () => { balance = 0; log('  [probe] balance set to 0 after the first paid reply'); };
  record.run = await runQuery('Call the ping tool once, then reply with exactly the text it returned.', {
    mcpServers: { probe: probeServer() }, allowedTools: ['mcp__probe__ping'], maxTurns: 3,
  });
} else if (scenario === 'resume') {
  balance = BIG;
  const sid = args.get('session');
  if (!sid) { console.error('--session <id> is required'); process.exit(2); }
  record.resumedSession = sid;
  record.run = await runQuery('In one word: what text did the ping tool return earlier?', {
    resume: sid, mcpServers: { probe: probeServer() }, allowedTools: ['mcp__probe__ping'], maxTurns: 2,
  });
} else {
  console.error('unknown --scenario (baseline | direct | refuse | midrun | resume)');
  process.exit(2);
}

await gateway.settled();
clearInterval(sampler);
gateway.endRun(runToken);

// Abandoned calls cost real money the gateway did not price. Counted conservatively: twice the cost of every reply
// usage seen in this run (cache writes at the 1-hour rate), or 0.01 USD per abandoned call if no usage was seen.
if (pendingAbandons.length) {
  const table = loadPriceTable();
  let tapped = 0;
  for (const r of requests) {
    const u: any = r.usageNonStream ?? (r.usageMessageStart ? { ...(r.usageMessageStart as object), ...((r.usageMessageDeltas ?? []).at(-1) as object) } : null);
    if (!u || typeof u.input_tokens !== 'number') continue;
    const ru: ReportedUsage = { model: MODEL, inputTokens: u.input_tokens, outputTokens: u.output_tokens ?? 0, cacheReadInputTokens: u.cache_read_input_tokens ?? 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: u.cache_creation_input_tokens ?? 0 };
    const c = costUsdMicros(ru, table);
    if (c.ok) tapped += c.costUsdMicros;
  }
  const est = tapped > 0 ? tapped * 2 : 10_000 * pendingAbandons.length;
  runMicros += est; runEstimatedMicros += est;
}

ledger.spentMicros += runMicros;
ledger.paidCalls += runPaidCalls;
ledger.estimatedMicros += runEstimatedMicros;
ledger.runs.push({ at: new Date().toISOString(), scenario: `${scenario}${scenario === 'refuse' ? ':' + refusalName : ''}`, micros: runMicros, paidCalls: runPaidCalls });
fs.writeFileSync(LEDGER, scrub(JSON.stringify(ledger, null, 2)));

let apiIps: string[] = [];
try { apiIps = (await dns.resolve4('api.anthropic.com')); } catch { /* */ }
Object.assign(record, {
  gatewayRequests: requests, chargerEvents, gatewayLog: sanitize(gatewayLog),
  connections: [...conns.entries()].map(([k, v]) => ({ conn: k, ...v })), apiAnthropicComIpv4: apiIps,
  frontUrl, runMicros, runPaidCalls, runEstimatedMicros, ledgerAfter: { spentMicros: ledger.spentMicros, paidCalls: ledger.paidCalls },
});
const file = path.join(OUT, `${new Date().toISOString().replace(/[:.]/g, '-')}-${scenario}${scenario === 'refuse' ? '-' + refusalName : ''}.json`);
fs.writeFileSync(file, scrub(JSON.stringify(sanitize(record), null, 2)));
log(`gateway saw ${requests.length} request(s): ${requests.map((r) => `${r.method} ${r.url} -> ${r.status}`).join('; ')}`);
log(`connections from the SDK's processes: ${[...conns.keys()].join('; ') || '(none sampled)'}`);
log(`this run: ${runPaidCalls} paid call(s), ${usd(runMicros)} (of which estimated ${usd(runEstimatedMicros)}); ALL RUNS: ${ledger.paidCalls} paid call(s), ${usd(ledger.spentMicros)} of ${usd(LIMIT_MICROS)}`);
log(`record: ${path.relative(ROOT, file)}`);
await gateway.close();
front.close();
process.exit(0);
