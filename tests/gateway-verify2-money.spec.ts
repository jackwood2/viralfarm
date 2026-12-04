// Verifier (docs/ORCHESTRATION.md, role 3), second pass, 2026-12-04: lib/gateway after 68af603 (requests refused
// before forwarding, floors, retried closes, the meter's bounds, deadlines, reading a reply to its end after the
// client leaves, the agent's environment). Report: docs/verification/credits-gateway-2-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused. Nothing here talks to a real provider.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { createGateway, costUsdMicros, type Gateway, type ReportedUsage } from '../lib/gateway';
import { loadPriceTable } from '../lib/agent/prices';
import {
  startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, sseEvents, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream,
} from './helpers/gateway';

const KEY = 'sk-ant-verify2-gateway-000000';
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  charger = new FakeCharger({ alice: 1e12, tiny: 1 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
});

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const body = (extra: Record<string, unknown>, model = 'claude-opus-5-5') => JSON.stringify({ model, max_tokens: 100, messages: [{ role: 'user', content: 'go' }], ...extra });

/** A client that sends the request and does not read the reply for `pauseMs`, then reads it to its end. */
function slowClient(gurl: string, token: string, reqBody: string, pauseMs: number): Promise<number> {
  const u = new URL(gurl);
  return new Promise((resolve) => {
    let got = 0;
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(reqBody))], agent: false }, (res) => {
      res.pause();
      setTimeout(() => {
        res.on('data', (d: Buffer) => { got += d.length; });
        const done = () => resolve(got);
        res.on('end', done); res.on('aborted', done); res.on('error', done); res.on('close', done);
        res.resume();
      }, pauseMs);
    });
    req.on('error', () => resolve(got));
    req.end(reqBody);
  });
}

describe('gateway second pass: the deadlines and a client that leaves or stalls', () => {
  it('F1, closed in c503753 (was FAULT (medium)): a client that stops reading longer than providerStallMs while the provider sends a 32 MB reply: the reply is read to its end and the call charged in full', async () => {
    // REQ-TECH-70: when the reply has been read, compute the cost and deduct it; REQ-PROD-58: ViralFarm absorbs no
    // provider cost. The agent's process holds the run credential and controls how fast it reads: a client that
    // pauses longer than providerStallMs (10 minutes by default; 400 ms here) gets every such call for nothing.
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, providerStallMs: 400 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    const filler = ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(16_000) } });
    let providerFinished = false;
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      res.write(events.slice(0, 2).join(''));
      for (let i = 0; i < 2_000; i++) res.write(filler); // about 32 MB, far more than the sockets buffer
      res.end(events.slice(2).join(''), () => { providerFinished = true; });
    });
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await slowClient(gurl, token, requestBody('claude-sonnet-5-5', true), 1_500);
    await g.settled();
    await g.close();
    expect(providerFinished).toBe(true);
    const [call] = c.list();
    expect({ state: call.state, cost: call.costUsdMicros, reason: call.reason }).toEqual({ state: 'closed', cost: 3000, reason: undefined });
  });

  it('a client that leaves mid-reply, thousands of bytes before the usage, is charged in full; 300 that leave at once at a balance of 1 millionth are all charged (RISK: the deficit is bounded only by how many are sent at once)', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    const hold: (() => void)[] = [];
    up.handle(async (_req, res) => {
      await new Promise<void>((r) => hold.push(r)); // every request passes the balance check before any is answered
      res.writeHead(200, ['content-type', 'text/event-stream']);
      for (const e of events) { res.write(e); await sleep(5); }
      res.end();
    });
    const token = gw.issueRunCredential({ creatorId: 'tiny', projectId: 'p' });
    const clients = Array.from({ length: 300 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true), onChunk: () => 'abort' }).catch(() => null));
    while (hold.length < 300) await sleep(5);
    for (const h of hold) h();
    await Promise.all(clients);
    await gw.settled();
    expect(charger.list().filter((x) => x.state === 'closed')).toHaveLength(300);
    expect(charger.balance('tiny')).toBe(1 - 300 * 3000);
  });

  it('closing the gateway (a deploy) lets every call in flight finish and charges it; a call still running past the grace is cut, abandoned and raised (rewritten in the third pass: c503753 changed this on purpose; right under REQ-PROD-58)', async () => {
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
      for (const e of events) { if (res.destroyed) return; res.write(e); await sleep(100); }
      res.end();
    });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const replies = Array.from({ length: 5 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null));
    await sleep(250);
    await gw.close();
    await Promise.all(replies);
    expect(charger.list().map((x) => x.state)).toEqual(Array(5).fill('closed'));
    expect(charger.list().every((x) => x.costUsdMicros === 3000)).toBe(true);
    expect(charger.alerts).toHaveLength(0);
    // Past the grace: a provider that never ends is cut, abandoned and raised.
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, closeGraceMs: 300 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.write(sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100)[0]); });
    const t2 = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = send(gurl, { headers: ANTHROPIC_HEADERS(t2), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null);
    await sleep(150);
    const t0 = Date.now();
    await g.close();
    await r;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(c.list().map((x) => x.state)).toEqual(['abandoned']);
    expect(c.alerts.every((a) => /shut down/.test(a.reason))).toBe(true);
    expect(c.alerts).toHaveLength(1);
  });
});

describe('gateway second pass: what a request may ask for', () => {
  it('refused before forwarding: server tools not on the list or in a new version or shape, an advisor tool, a non-empty mcp_servers of any shape, a priority tier, other geographies and speeds', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const refused = [
      { tools: [{ type: 'code_execution_20260120', name: 'code_execution' }] },
      { tools: [{ type: 'web_search_2026', name: 'web_search' }] },
      { tools: [{ type: 'web_search_20260209_beta', name: 'web_search' }] },
      { tools: [{ type: 'WEB_SEARCH_20260209', name: 'web_search' }] },
      { tools: [{ type: 'advisor_20260301', name: 'advisor' }] },
      { tools: [{ type: 'tool_search_tool_bm25_20251119', name: 't' }] },
      { tools: [{ name: 'mine', input_schema: { type: 'object' } }, { type: 'mcp_toolset', mcp_server_name: 'x' }] },
      { mcp_servers: {} }, { mcp_servers: [{}] }, { mcp_servers: 'x' },
      { service_tier: 'priority' }, { service_tier: 'Standard_only' }, { service_tier: '' },
      { inference_geo: 'US' }, { inference_geo: 'eu' }, { speed: 'Standard' }, { speed: '' }, { speed: 0 },
      { 'speed': 'fast' },
    ];
    for (const extra of refused) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: body(extra) });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('priced things are forwarded: US-only inference, web search and web fetch in their newer versions, standard_only, custom and client tools', async () => {
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 10, output: 1 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const allowed = [
      { inference_geo: 'us' }, { service_tier: 'standard_only' },
      { tools: [{ type: 'web_search_20260209', name: 'web_search' }, { type: 'web_fetch_20260209', name: 'web_fetch' }] },
      { tools: [{ type: 'memory_20250818', name: 'memory' }, { type: 'computer_20251124', name: 'computer', display_width_px: 10, display_height_px: 10 }] },
    ];
    for (const extra of allowed) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: body(extra) });
      expect(r.status, JSON.stringify(extra)).toBe(200);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(allowed.length);
  });

  it('refused before forwarding (rewritten in the third pass: c503753 closed this risk on purpose): a key given twice, a differently cased key the check reads, a container, a compaction edit; nothing recorded or forwarded', async () => {
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 10, output: 1 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const raw = [
      '{"model":"claude-opus-5-5","max_tokens":100,"speed":"fast","messages":[{"role":"user","content":"go"}],"speed":"standard"}',
      '{"model":"claude-opus-5-5","max_tokens":100,"tools":[{"type":"code_execution_20250825","name":"code_execution","type":"custom","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"go"}]}',
      body({ Speed: 'fast', Service_Tier: 'priority' }),
      body({ container: { skills: [{ type: 'anthropic', skill_id: 'pptx', version: 'latest' }] } }),
      body({ context_management: { edits: [{ type: 'compact_20260112' }] } }),
    ];
    for (const b of raw) {
      const r = await send(url, { headers: [...ANTHROPIC_HEADERS(token), 'anthropic-beta', 'fast-mode-2026-02-01,compact-2026-01-12'], body: b });
      expect(r.status, b).toBe(400);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('paths other than /v1/messages and its count_tokens are refused, nothing forwarded: batches, files, models, the old completions, case and slash variants', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    for (const path of ['/v1/messages/batches', '/v1/messages/batches/msgbatch_1/results', '/v1/files', '/v1/models', '/v1/complete', '/V1/messages', '/v1/Messages', '/v1/messages/', '/v1//messages', '/v1/messages/count_tokens/', '/v1/messages%2fbatches', '/v2/messages']) {
      const r = await send(url, { path, headers: ANTHROPIC_HEADERS(token), body: body({}) });
      expect(r.status, path).toBe(404);
    }
    expect(up.requests).toHaveLength(0);
  });
});

describe('gateway second pass: prices against docs/evidence/provider-prices.md', () => {
  // Dollars per million tokens from provider-prices.md 1.1, as millionths of a dollar per token x 1e6: in, 5m, 1h, read, out.
  const EVIDENCE: Record<string, number[]> = {
    'claude-fable-5-2': [8, 10, 16, 0.2, 40],
    'claude-opus-5-5': [4, 5, 8, 0.2, 20],
    'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
    'claude-haiku-5-5': [0.1, 0.125, 0.2, 0.01, 0.5],
    'claude-haiku-5-5/long': [0.5, 0.625, 1, 0.05, 2.5],
  };
  // In thousandths of a millionth of a dollar per token, so every rate is a whole number.
  const milli = (d: number) => BigInt(Math.round(d * 1000));
  function expected(u: ReportedUsage, rates: number[], us: boolean): number {
    const [i, w5, w1, r, o] = rates.map(milli);
    let total = BigInt(u.inputTokens) * i + BigInt(u.cacheWrite5mInputTokens) * w5 + BigInt(u.cacheWrite1hInputTokens) * w1 + BigInt(u.cacheReadInputTokens) * r + BigInt(u.outputTokens) * o;
    let den = 1000n;
    if (us) { total *= 11n; den *= 10n; }
    return Number((total + den - 1n) / den) + (u.webSearchRequests ?? 0) * 10_000; // $10 per 1,000 searches (1.4)
  }
  const table = loadPriceTable({});
  const U = (model: string, a: Partial<ReportedUsage>): ReportedUsage => ({ model, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0, ...a });

  it('every token kind of every model, US-only at 1.1 times (searches not multiplied), web searches at $0.01 each, rounded up once', () => {
    for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      for (const us of [false, true]) {
        const u = U(model, { inputTokens: 12_345, outputTokens: 6_789, cacheReadInputTokens: 23_456, cacheWrite5mInputTokens: 3_333, cacheWrite1hInputTokens: 1_111, webSearchRequests: 7, ...(us ? { inferenceGeo: 'us' as const } : {}) });
        const c = costUsdMicros(u, table);
        expect(c.ok && c.costUsdMicros, `${model} us=${us}`).toBe(expected(u, EVIDENCE[model], us));
      }
    }
  });

  it('Haiku 5.5\'s long-prompt tier starts above 100,000 tokens of input of every kind, cache reads and writes included', () => {
    const at = U('claude-haiku-5-5', { inputTokens: 40_000, cacheReadInputTokens: 50_000, cacheWrite5mInputTokens: 5_000, cacheWrite1hInputTokens: 5_000, outputTokens: 1_000 });
    const over = { ...at, inputTokens: 40_001 };
    const a = costUsdMicros(at, table);
    const b = costUsdMicros(over, table);
    expect(a.ok && a.costUsdMicros).toBe(expected(at, EVIDENCE['claude-haiku-5-5'], false));
    expect(b.ok && b.costUsdMicros).toBe(expected(over, EVIDENCE['claude-haiku-5-5/long'], false));
  });
});

describe('gateway second pass: floors', () => {
  it('RISK: a floor can be zero: a reply with no tokens and an unpriced kind is closed at 0 and raised, and a creator at 1 millionth is not stopped by it', async () => {
    up.handle(jsonReply(messageJson('claude-opus-5-5', { ...wireUsage({ input: 0, output: 0 }), speed: 'fast', server_tool_use: { code_execution_requests: 3 } })));
    const token = gw.issueRunCredential({ creatorId: 'tiny', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: body({}) });
    await gw.settled();
    expect(charger.list()[0]).toMatchObject({ state: 'closed', confirmed: false, costUsdMicros: 0 });
    expect(charger.floors).toHaveLength(1);
    expect(charger.balance('tiny')).toBe(1);
  });

  it('a floor counts what the reply reports (rewritten in the third pass: c503753 changed this on purpose): fast mode at evidence 1.3\'s Opus 5.5 fast prices, iterations that add up to more than the totals at their sums; both raised', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    up.handle(jsonReply(messageJson('claude-opus-5-5', { ...wireUsage({ input: 100_000, output: 10_000 }), speed: 'fast' })));
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: body({}) });
    up.handle(jsonReply(messageJson('claude-opus-5-5', { ...wireUsage({ input: 2_000, output: 500 }), iterations: [
      { type: 'compaction', input_tokens: 150_000, output_tokens: 3_000 }, { type: 'message', input_tokens: 2_000, output_tokens: 500 },
    ] })));
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: body({}) });
    await gw.settled();
    const [fast, compacted] = charger.list();
    expect(fast).toMatchObject({ confirmed: false, costUsdMicros: 100_000 * 8 + 10_000 * 40 }); // evidence 1.3: Opus 5.5 fast $8 / $40
    expect(compacted).toMatchObject({ confirmed: false, costUsdMicros: 152_000 * 4 + 3_500 * 20 }); // the iterations' sums
    expect(charger.floors).toHaveLength(2);
  });
});

describe('gateway second pass: the meter\'s bounds against real-sized replies', () => {
  it('a plain reply of 5,000 tool_use blocks with large inputs and a stream of 3,000 content blocks are measured and charged exactly', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const content = Array.from({ length: 5_000 }, (_, i) => ({ type: 'tool_use', id: `toolu_${i}`, name: 'edit', input: { path: `/a/${i}`, lines: Array.from({ length: 20 }, (_, j) => ({ n: j, text: 'y'.repeat(50) })) } }));
    up.handle(jsonReply(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content, stop_reason: 'tool_use', stop_sequence: null, usage: wireUsage({ input: 1000, output: 100 }) })));
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    const start = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    const blocks: string[] = [];
    for (let i = 0; i < 3_000; i++) {
      blocks.push(ev('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `toolu_${i}`, name: 'edit', input: {} } }));
      blocks.push(ev('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: '{"path": "/a/' + i + '"}' } }));
      blocks.push(ev('content_block_stop', { type: 'content_block_stop', index: i }));
    }
    const iDelta = start.findIndex((e) => e.startsWith('event: message_delta'));
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.end([start[0], ...blocks, ...start.slice(iDelta)].join('')); });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(charger.list().map((x) => [x.state, x.confirmed, x.costUsdMicros])).toEqual([['closed', true, 3000], ['closed', true, 3000]]);
  });

  it('RISK: a usage object past the meter\'s bounds (here 1,200 iterations) is abandoned with nothing deducted, rather than charged at the input and output it does carry; needs a hostile or very unusual provider reply', async () => {
    const its = Array.from({ length: 1_200 }, () => ({ type: 'message', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }));
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...wireUsage({ input: 100_000, output: 10_000 }), iterations: its })));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(charger.list()[0]).toMatchObject({ state: 'abandoned' });
    expect(charger.list()[0].reason).toContain('10000 values');
  });
});

describe('gateway second pass: the agent\'s environment (docs/evidence/agent-sdk.md section 4)', () => {
  it('what the probe passes (CLAUDE_CONFIG_DIR) reaches the agent; routes and credentials passed on purpose throw, in any case and with any suffix', () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const env = gw.agentEnvironment(token, { PATH: '/bin', HOME: '/h' }, { CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/h', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000', ANTHROPIC_API_KEY: token });
    for (const k of ['anthropic_base_url', 'Anthropic_Auth_Token', 'ANTHROPIC_BEDROCK_BASE_URL', 'claude_code_use_vertex', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'aws_secret_access_key', 'http_proxy', 'Https_Proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_DIR', 'node_options']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'x' }), k).toThrow();
    }
  });

  it('RISK: extra is checked only for routes, forced names and the provider\'s key as written: another secret of the host (a database address) or the key encoded is passed to the agent if the caller passes it', () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const env = gw.agentEnvironment(token, {}, { DATABASE_URL: 'postgres://service:secret@db/x', KEY_B64: Buffer.from(KEY).toString('base64') });
    expect(env.DATABASE_URL).toBe('postgres://service:secret@db/x');
    expect(env.KEY_B64).toBe(Buffer.from(KEY).toString('base64'));
  });
});
