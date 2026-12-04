// REQ-TECH-69: every model request the agent makes goes through a gateway ViralFarm runs; the provider's key is
// held by the gateway only and added there.
//
// RTM: "the agent's process is started with the gateway's address and without the provider's key; a model request
// reaches the stand-in provider with the key added by the gateway; no request goes anywhere else".
//
// What is not proven here: that the real Agent SDK obeys ANTHROPIC_BASE_URL for every model request and sends
// nothing else to Anthropic (version checks, downloads: evidence section 4, "Other traffic bypasses the gateway").
// That needs the real SDK in a network sandbox.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, rawValues, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';

const PROVIDER_KEY = 'sk-ant-test-provider-key-0000000000000000';
const PROMPT = 'A secret prompt about a dancing teapot';

let up: Upstream;
let gw: Gateway;
let gwUrl: string;
let charger: FakeCharger;
const logs: GatewayLogEntry[] = [];

beforeAll(async () => {
  up = await startUpstream();
  charger = new FakeCharger({ alice: 5_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: PROVIDER_KEY, charger, log: (e) => logs.push(e) });
  gwUrl = (await gw.listen(0, '127.0.0.1')).url;
});
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(() => { up.requests.length = 0; });

describe('REQ-TECH-69 model requests go through the gateway, which alone holds the key', () => {
  it("the agent's environment has the gateway's address and a run token, and never the provider's key", () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const base = {
      PATH: '/usr/bin', HOME: '/home/agent',
      ANTHROPIC_API_KEY: PROVIDER_KEY, ANTHROPIC_AUTH_TOKEN: 'some-bearer', ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      MY_COPY_OF_THE_KEY: PROVIDER_KEY, WRAPPED: `x${PROVIDER_KEY}y`,
    };
    const env = gw.agentEnvironment(token, base);
    expect(env.ANTHROPIC_BASE_URL).toBe(gwUrl);
    expect(env.ANTHROPIC_API_KEY).toBe(token);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/agent');
    for (const v of Object.values(env)) expect(v).not.toContain(PROVIDER_KEY);
    expect(() => gw.agentEnvironment('not-a-token', base)).toThrow();
    gw.endRun(token);
  });

  it("the agent's environment is built from an allow-list: no other route or credential for model calls reaches it, and the SDK's optional traffic and auto-memory are off", () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const base = {
      PATH: '/usr/bin', HOME: '/home/agent', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TMPDIR: '/tmp/agent', TZ: 'UTC',
      // other routes and credentials (docs/evidence/agent-sdk.md section 4, and the cloud providers' variables)
      CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://b.invalid',
      ANTHROPIC_VERTEX_PROJECT_ID: 'x', ANTHROPIC_VERTEX_BASE_URL: 'https://v.invalid', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: other',
      ANTHROPIC_MODEL: 'claude-opus-5-5', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 's', AWS_PROFILE: 'p',
      GOOGLE_APPLICATION_CREDENTIALS: '/creds.json', CLOUDSDK_CONFIG: '/gc', HTTP_PROXY: 'http://p.invalid', HTTPS_PROXY: 'http://p.invalid',
      https_proxy: 'http://p.invalid', ALL_PROXY: 'socks5://p.invalid', NO_PROXY: '*', NODE_OPTIONS: '--require /evil.js',
      NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: '/ca.pem', CLAUDE_CODE_OAUTH_TOKEN: 'o',
      // anything else of the host's
      DATABASE_URL: 'postgres://secret', SOME_SERVICE_TOKEN: 't', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
    };
    const env = gw.agentEnvironment(token, base, { CLAUDE_CONFIG_DIR: '/agent/config', ENABLE_TOOL_SEARCH: 'false' });
    expect(env).toEqual({
      PATH: '/usr/bin', HOME: '/home/agent', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TMPDIR: '/tmp/agent', TZ: 'UTC',
      CLAUDE_CONFIG_DIR: '/agent/config', ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ANTHROPIC_BASE_URL: gwUrl, ANTHROPIC_API_KEY: token,
    });
    // passed on purpose, a route or credential is a mistake of ours: refused loudly
    for (const k of ['ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION', 'HTTPS_PROXY', 'https_proxy', 'GOOGLE_APPLICATION_CREDENTIALS', 'NODE_OPTIONS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'x' }), k).toThrow();
    }
    expect(() => gw.agentEnvironment(token, {}, { SOMETHING: `a${PROVIDER_KEY}b` })).toThrow();
    // risk d: names that look like a secret are refused; what else extra holds is the caller's responsibility
    for (const k of ['GITHUB_TOKEN', 'STRIPE_SECRET_KEY', 'stripe_key', 'SUPABASE_SERVICE_ROLE_SECRET', 'DB_PASSWORD', 'PGPASSWORD']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'x' }), k).toThrow(/looks like a secret/);
    }
    expect(gw.agentEnvironment(token, {}, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000', KEYBOARD_LAYOUT: 'us' })).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000', KEYBOARD_LAYOUT: 'us' });
    // the third report's RISK: names in the SDK's binary that look like other routes for its traffic (any *PROXY*, any
    // *BASE_URL) are refused too, whatever their prefix; what lib/runner passes still is not
    for (const k of ['CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_PROXY_URL', 'GLOBAL_AGENT_HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'some_base_url', 'BASE_URL']) {
      expect(() => gw.agentEnvironment(token, {}, { [k]: 'http://elsewhere.invalid' }), k).toThrow(/another route/);
    }
    expect(gw.agentEnvironment(token, {}, { HOME: '/h', CLAUDE_CONFIG_DIR: '/c', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000', ENABLE_PROMPT_CACHING_1H: '1', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1' })).toMatchObject({ CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1' });
    gw.endRun(token);
  });

  it("the SDK's reachability check (HEAD /api/hello, no credential) is answered quietly: 200, nothing forwarded, nothing logged", async () => {
    const before = logs.length;
    const u = new URL(gwUrl);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, method: 'HEAD', path: '/api/hello', headers: { 'user-agent': 'Bun/1.4.6' }, agent: false },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(200);
    expect(up.requests).toHaveLength(0);
    expect(logs.length).toBe(before);
    // any other path without a credential is still refused
    expect((await send(gwUrl, { path: '/api/hello2', body: '' })).status).toBe(401);
  });

  it('a model request reaches the stand-in provider once, with the key added by the gateway and the path kept', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 5 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const r = await send(gwUrl, { path: '/v1/messages?beta=true', headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false, PROMPT) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(up.requests).toHaveLength(1);
    const got = up.requests[0];
    expect(got.method).toBe('POST');
    expect(got.url).toBe('/v1/messages?beta=true');
    expect(rawValues(got.rawHeaders, 'x-api-key')).toEqual([PROVIDER_KEY]);
    // the client's credential is not forwarded, in either header
    expect(got.rawHeaders.join('\n')).not.toContain(token);
    expect(rawValues(got.rawHeaders, 'authorization')).toEqual([]);
    expect(got.body.toString()).toBe(requestBody('claude-sonnet-5-5', false, PROMPT));
    gw.endRun(token);
  });

  it("the client's own x-api-key and Authorization never reach the provider (Bearer form)", async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 5 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const headers = ['authorization', `Bearer ${token}`, 'anthropic-version', '2023-06-01', 'content-type', 'application/json'];
    const r = await send(gwUrl, { headers, body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(up.requests).toHaveLength(1);
    expect(rawValues(up.requests[0].rawHeaders, 'authorization')).toEqual([]);
    expect(rawValues(up.requests[0].rawHeaders, 'x-api-key')).toEqual([PROVIDER_KEY]);
    expect(up.requests[0].rawHeaders.join('\n')).not.toContain(token);
    gw.endRun(token);
  });

  it('count_tokens is forwarded to the same provider with the key added', async () => {
    up.handle(jsonReply(JSON.stringify({ input_tokens: 42 })));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const r = await send(gwUrl, { path: '/v1/messages/count_tokens?beta=true', headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.toString())).toEqual({ input_tokens: 42 });
    expect(up.requests.map((q) => q.url)).toEqual(['/v1/messages/count_tokens?beta=true']);
    expect(rawValues(up.requests[0].rawHeaders, 'x-api-key')).toEqual([PROVIDER_KEY]);
    gw.endRun(token);
  });

  it('no request goes anywhere else: another path is refused, and a request naming another host still goes only to the configured provider', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 5 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    for (const path of ['/v1/complete', '/v1/models', '/v1/messages/batches', '/v1/files', '/v1/messages/../models']) {
      const r = await send(gwUrl, { path, headers: ANTHROPIC_HEADERS(token), body: '{}' });
      expect(r.status, path).toBe(404);
    }
    expect(up.requests).toHaveLength(0);

    // an absolute-form request line and a Host header naming somewhere else
    const u = new URL(gwUrl);
    const body = requestBody('claude-sonnet-5-5', false);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: 'http://elsewhere.invalid/v1/messages',
        headers: ['Host', 'elsewhere.invalid', ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))], agent: false },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
      req.on('error', reject);
      req.end(body);
    });
    await gw.settled();
    expect(status).toBe(200);
    expect(up.requests).toHaveLength(1);
    expect(up.requests[0].url).toBe('/v1/messages');
    expect(rawValues(up.requests[0].rawHeaders, 'host')).toEqual([new URL(up.url).host]);
    gw.endRun(token);
  });

  it('the key is never returned, never serialised and never logged; nor is a run token or a prompt', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 5 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p1' });
    const ok = await send(gwUrl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false, PROMPT) });
    const refused = await send(gwUrl, { headers: ANTHROPIC_HEADERS('forged'), body: requestBody('claude-sonnet-5-5', false, PROMPT) });
    const unknownModel = await send(gwUrl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-made-up-9', false, PROMPT) });
    await gw.settled();
    for (const r of [ok, refused, unknownModel]) {
      expect(r.body.toString()).not.toContain(PROVIDER_KEY);
      expect(r.rawHeaders.join('\n')).not.toContain(PROVIDER_KEY);
    }
    expect(JSON.stringify(gw)).not.toContain(PROVIDER_KEY);
    expect(Object.values(gw).map(String).join('\n')).not.toContain(PROVIDER_KEY);
    expect(logs.length).toBeGreaterThan(0);
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(PROVIDER_KEY);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('forged');
    expect(logged).not.toContain(PROMPT);
    expect(logged).not.toContain('dancing teapot');
    gw.endRun(token);
  });
});
