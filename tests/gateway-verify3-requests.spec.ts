// Verifier (docs/ORCHESTRATION.md, role 3), third pass, 2026-12-04: lib/gateway's request checks after c503753 (a key
// given twice, keys differing in case, container, context_management) and agentEnvironment's secret names.
// Report: docs/verification/credits-gateway-3-2026-12-04.md.
//
// RISK tests pass and record behaviour that breaks no row's words; the rest pass. Nothing talks to a real provider.
// Two RISK tests were rewritten by the fourth pass (docs/verification/credits-gateway-4-2026-12-04.md) when 4a63054
// closed them.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createGateway, type Gateway } from '../lib/gateway';
import { duplicateKey } from '../lib/gateway/json';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, ANTHROPIC_HEADERS, type Upstream } from './helpers/gateway';

const KEY = 'sk-ant-verify3-requests-000000';
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
let token: string;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }))));
  charger = new FakeCharger({ alice: 1e12 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
  token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
});

const post = (body: string | Buffer) => send(url, { headers: ANTHROPIC_HEADERS(token), body });
const M = '"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"x"}]';

describe('gateway third pass: a key given twice (lib/gateway/json.ts)', () => {
  it('refused when the two spellings decode to the same key: an escaped letter, an escaped surrogate pair against the character itself, in either order, at depth', async () => {
    const refused = [
      `{${M},"sp\\u0065ed":"fast","speed":"standard"}`,
      `{${M},"speed":"standard","sp\\u0065ed":"fast"}`,
      `{${M},"service_tier":"standard_only","\\u0073ervice_tier":"priority"}`,
      `{${M},"metadata":{"\\ud83d\\ude00":1,"😀":2}}`,
      `{${M},"tools":[{"name":"a","input_schema":{"type":"object"}},{"name":"b","type":"custom","t\\u0079pe":"code_execution_20250825"}]}`,
      `{${M},"x":[[[{"a":{"b":[{"k":1,"k":2}]}}]]]}`,
    ];
    for (const b of refused) {
      const r = await post(b);
      expect(r.status, b).toBe(400);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('not refused: the same key in sibling objects or at other depths, keys that differ only by an escaped backslash or quote, JSON text that repeats a key inside a string value, numbers that look like keys; forwarded byte for byte', async () => {
    const allowed = [
      `{${M},"metadata":{"a":{"a":{"a":1}},"b":{"a":2}}}`,
      `{${M},"metadata":{"a\\\\":1,"a":2,"a\\"":3,"a\\\\\\"":4}}`,
      `{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"{\\"speed\\":\\"fast\\",\\"speed\\":\\"standard\\"}"},{"role":"assistant","content":"ok"},{"role":"user","content":"\\"speed\\":1,\\"speed\\":2"}]}`,
      `{${M},"metadata":{"1":1,"1.0":2,"10e-1":3}}`,
      `{${M},"metadata":{"\\ud800":1,"\\udc00":2}}`,
    ];
    for (const b of allowed) {
      expect(duplicateKey(b), b).toBeNull();
      const r = await post(b);
      expect(r.status, b).toBe(200);
    }
    await gw.settled();
    expect(up.requests.map((q) => q.body.toString())).toEqual(allowed);
  });

  it('the request shapes the real Agent SDK 0.3.336 sends (the probe note, section 1: the turn and the title request; context_management as its CLI builds it: a clear_thinking_20251015 edit with keep "all" and a clear_tool_uses_20250919 edit with trigger, keep, clear_at_least and exclude_tools) are all forwarded unchanged', async () => {
    const turn = {
      model: 'claude-haiku-5-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Make a plan.', cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'toolu_1', name: 'mcp__viralfarm__show_plan', input: { title: 'T', markdown: '# type\n"type": "x"' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'pong-7731' }] }] },
      ],
      system: [{ type: 'text', text: 'You are' }, { type: 'text', text: ' a video agent.' }, { type: 'text', text: '.', cache_control: { type: 'ephemeral' } }],
      tools: [
        { name: 'mcp__viralfarm__show_plan', description: 'Show a plan', input_schema: { type: 'object', properties: { title: { type: 'string' }, markdown: { type: 'string' }, type: { type: 'string' } }, required: ['title'], additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#' } },
      ],
      metadata: { user_id: 'user_abc_account__session_1' },
      max_tokens: 128000,
      thinking: { type: 'adaptive', display: 'updates' },
      context_management: { edits: [
        { type: 'clear_thinking_20251015', keep: 'all' },
        { type: 'clear_tool_uses_20250919', trigger: { type: 'tool_uses', value: 30 }, keep: { type: 'tool_uses', value: 5 }, clear_at_least: { type: 'input_tokens', value: 20000 }, exclude_tools: ['mcp__viralfarm__show_plan'] },
      ] },
      output_config: { effort: 'low' },
      stream: false,
    };
    const title = {
      model: 'claude-haiku-5-5', max_tokens: 128000, system: [{ type: 'text', text: 'Generate a title. '.repeat(170) }],
      messages: [{ role: 'user', content: 'x' }], output_config: { effort: 'medium', format: { type: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } } },
      metadata: { user_id: 'u' }, stream: false,
    };
    const bodies = [JSON.stringify(turn), JSON.stringify(title), JSON.stringify({ ...turn, context_management: { edits: [] } }), JSON.stringify({ ...turn, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] } })];
    for (const b of bodies) {
      const r = await send(url, { path: '/v1/messages?beta=true', headers: ANTHROPIC_HEADERS(token), body: b });
      expect(r.status, b.slice(0, 80)).toBe(200);
    }
    await gw.settled();
    expect(up.requests.map((q) => q.body.toString())).toEqual(bodies);
  });

  it('context_management: a compaction edit, an unknown edit, a key besides edits, a cased Type are refused; a clearing edit of a later dated version is allowed (it matches by pattern)', async () => {
    const cm = (v: unknown) => JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 5, messages: [{ role: 'user', content: 'x' }], context_management: v });
    for (const v of [{ edits: [{ type: 'compact_20260112' }] }, { edits: [{ type: 'clear_everything_20270101' }] }, { edits: [], compaction: true }, { edits: [{ Type: 'compact_20260112', type: 'clear_thinking_20251015' }] }, { edits: [{ type: 'clear_thinking_2025101' }] }, { edits: [{ type: 'xclear_thinking_20251015' }] }, { edits: [{ type: 'clear_thinking_20251015_compact' }] }, 'clear']) {
      expect((await post(cm(v))).status, JSON.stringify(v)).toBe(400);
    }
    expect((await post(cm({ edits: [{ type: 'clear_thinking_20991231', keep: { type: 'thinking_turns', value: 1 } }] }))).status).toBe(200);
    await gw.settled();
    expect(up.requests).toHaveLength(1);
  });

  it('the third pass\'s RISK, closed in 4a63054 (rewritten by the fourth pass): a body that is not valid UTF-8 (an overlong "e" in a key, which a lenient decoder would read as "speed") and a top-level key that is not printable ASCII (the long s, U+017F, which full Unicode case folding maps to "s") are refused 400; nothing is recorded or forwarded. A long s below the top level is forwarded as sent (the check reads only top-level keys there)', async () => {
    const overlong = Buffer.concat([Buffer.from(`{${M},"spe`), Buffer.from([0xc1, 0xa5]), Buffer.from('d":"fast"}')]);
    const longS = `{${M},"ſpeed":"fast"}`;
    const nested = `{${M},"metadata":{"ſpeed":"fast"}}`;
    expect((await post(overlong)).status).toBe(400);
    expect((await post(longS)).status).toBe(400);
    expect((await post(nested)).status).toBe(200);
    await gw.settled();
    expect(up.requests.map((q) => q.body.toString())).toEqual([nested]);
    expect(charger.list()).toHaveLength(1);
  });
});

describe('gateway third pass: agentEnvironment\'s secret names', () => {
  it('what lib/runner passes in extra is accepted (HOME, CLAUDE_CONFIG_DIR, ENABLE_TOOL_SEARCH, CLAUDE_CODE_MAX_OUTPUT_TOKENS, ENABLE_PROMPT_CACHING_1H): *_TOKENS is not *_TOKEN; secret-looking names in any case are refused', () => {
    const env = gw.agentEnvironment(token, { PATH: '/usr/bin' }, { HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '/tmp/c', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000', ENABLE_PROMPT_CACHING_1H: '1', MAX_THINKING_TOKENS: '1000' });
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('32000');
    expect(env.ENABLE_TOOL_SEARCH).toBe('false');
    for (const k of ['GITHUB_TOKEN', 'github_token', 'PGPASSWORD', 'db_password_file', 'STRIPE_SECRET', 'MY_API_KEY', 'CLAUDE_CODE_GATEWAY_TOKEN', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'v' }), k).toThrow();
    }
  });

  it('the third pass\'s RISK, closed in 4a63054 (rewritten by the fourth pass): names the SDK\'s CLI binary holds that look like other routes for its traffic are refused in extra (any name holding PROXY or ending in the word BASE_URL): CLAUDE_CODE_API_BASE_URL, CLAUDE_CODE_HTTPS_PROXY, CLAUDE_CODE_PROXY_URL, GLOBAL_AGENT_HTTPS_PROXY, NODE_USE_ENV_PROXY, in any case; DATABASE_URL and CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK (not a route) are still passed', () => {
    for (const k of ['CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_PROXY_URL', 'GLOBAL_AGENT_HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'claude_code_api_base_url', 'BASE_URL']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'http://elsewhere.invalid' }), k).toThrow();
    }
    const env = gw.agentEnvironment(token, {}, { DATABASE_URL: 'postgres://x.invalid/db', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1' });
    expect([env.DATABASE_URL, env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK]).toEqual(['postgres://x.invalid/db', '1']);
  });
});
