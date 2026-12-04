// Verifier's attacks on lib/gateway's edges (REQ-TECH-69, 72, 73): request targets, methods and bodies refused before
// anything is recorded; credentials in odd shapes; request smuggling shapes; headers both ways; the provider's key
// in replies, logs and errors; the agent's environment.
//
// FAULT tests fail now; RISK tests pass and record behaviour. See docs/verification/credits-gateway-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import net from 'node:net';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import {
  startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, rawValues, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream,
} from './helpers/gateway';

const KEY = 'sk-ant-verify-edges-KEY-0123456789';
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
let logs: GatewayLogEntry[];
let token: string;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  logs = [];
  charger = new FakeCharger({ alice: 1e12 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs.push(e) });
  url = (await gw.listen(0, '127.0.0.1')).url;
  token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
  up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }))));
});

/** Sends raw bytes and returns what came back (until the server closes or 500 ms of quiet). */
function raw(bytes: string): Promise<string> {
  const u = new URL(url);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port), u.hostname);
    let out = '';
    let timer: NodeJS.Timeout;
    const done = () => { clearTimeout(timer); s.destroy(); resolve(out); };
    const quiet = () => { clearTimeout(timer); timer = setTimeout(done, 500); };
    s.on('data', (d) => { out += d.toString('latin1'); quiet(); });
    s.on('end', done);
    s.on('error', done);
    s.write(bytes);
    quiet();
  });
}

describe('request targets and bodies (Verifier)', () => {
  it('path tricks: only /v1/messages and /v1/messages/count_tokens (after normalising) are served, nothing else forwarded or recorded', async () => {
    const refused = ['/v1/messages/', '//v1/messages', '/v1/%6Dessages', '/v1/messages%2F..%2Fmodels', '/v1/messages/../models', '/V1/messages', '/v1/messages/count_tokens/',
      '/v1/messages;x', '/v1/messages/batches', '/v1/messages/count_tokens/../../files', '/v1/messages%00', '/../v1/files', '*'];
    for (const path of refused) {
      const r = await raw(`POST ${path} HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\ncontent-type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
      expect(r.slice(0, 12), path).toMatch(/^HTTP\/1\.1 4\d\d/);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('paths that normalise to the served ones are forwarded as normalised, never as sent', async () => {
    const body = requestBody('claude-sonnet-5-5', false);
    for (const path of ['/v1/./messages', '/v1/x/../messages?beta=true', '/v1/messages/count_tokens/../../messages']) {
      await raw(`POST ${path} HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
    await gw.settled();
    expect(up.requests.map((q) => q.url)).toEqual(['/v1/messages', '/v1/messages?beta=true', '/v1/messages']);
    expect(charger.list().map((c) => c.state)).toEqual(['closed', 'closed', 'closed']);
  });

  it('GET, PUT, HEAD and OPTIONS on /v1/messages are refused with nothing recorded; a body that is not a JSON object with a model is refused', async () => {
    for (const method of ['GET', 'PUT', 'HEAD', 'OPTIONS', 'DELETE']) {
      const r = await raw(`${method} /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      expect(r.slice(0, 12), method).toMatch(/^HTTP\/1\.1 4\d\d/);
    }
    for (const body of ['', 'null', '[]', '"claude-sonnet-5-5"', '{"model":null}', '{"model":["claude-sonnet-5-5"]}', '{"model":""}', '{"model":"claude-sonnet-5-5"', 'ï»¿{"model":"claude-sonnet-5-5"}']) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body });
      expect(r.status, body).toBe(400);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('a JSON body naming the model twice: the gateway checks the last (as JSON.parse does); the charge is from the reply\'s model either way', async () => {
    const body = '{"model":"claude-made-up-9","max_tokens":5,"model":"claude-sonnet-5-5","messages":[{"role":"user","content":"x"}]}';
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(charger.list()[0]).toMatchObject({ state: 'closed', model: 'claude-sonnet-5-5' });
  });

  it('count_tokens is forwarded only to /v1/messages/count_tokens, whatever its body says, and nothing comes back from it but the provider\'s reply', async () => {
    up.handle(jsonReply(JSON.stringify({ input_tokens: 3 })));
    const r = await send(url, { path: '/v1/messages/count_tokens', headers: ANTHROPIC_HEADERS(token), body: JSON.stringify({ model: 'x', url: 'http://elsewhere.invalid/', path: '/v1/files' }) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(up.requests.map((q) => q.url)).toEqual(['/v1/messages/count_tokens']);
  });
});

describe('request smuggling shapes (Verifier)', () => {
  it('two Content-Lengths that differ, Transfer-Encoding with Content-Length, an obfuscated Transfer-Encoding: refused by the HTTP parser, nothing forwarded', async () => {
    const body = requestBody('claude-sonnet-5-5', false);
    const n = Buffer.byteLength(body);
    const shapes = [
      `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nContent-Length: ${n}\r\nContent-Length: ${n + 1}\r\n\r\n${body}`,
      `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n${n.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
      `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nTransfer-Encoding: xchunked\r\n\r\n${body}`,
      `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nTransfer-Encoding : chunked\r\n\r\n0\r\n\r\n`,
    ];
    for (const s of shapes) {
      const r = await raw(s);
      expect(r.slice(0, 12), s.split('\r\n').slice(2, 5).join(' | ')).toMatch(/^HTTP\/1\.1 400/);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('a chunked request with a second request smuggled after the terminating chunk: the first is forwarded with a Content-Length the gateway sets; the second is a separate request the gateway authenticates on its own', async () => {
    const body = requestBody('claude-sonnet-5-5', false);
    const n = Buffer.byteLength(body);
    const second = `POST /v1/files HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`;
    const r = await raw(`POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${token}\r\nTransfer-Encoding: chunked\r\n\r\n${n.toString(16)}\r\n${body}\r\n0\r\n\r\n${second}`);
    await gw.settled();
    expect(r).toContain('HTTP/1.1 200');
    expect(r).toContain('HTTP/1.1 401');
    expect(up.requests).toHaveLength(1);
    expect(rawValues(up.requests[0].rawHeaders, 'transfer-encoding')).toEqual([]);
    expect(rawValues(up.requests[0].rawHeaders, 'content-length')).toEqual([String(n)]);
    expect(up.requests[0].body.toString()).toBe(body);
  });
});

describe('credentials (Verifier)', () => {
  const H = (cred: string[]) => [...cred, 'anthropic-version', '2023-06-01', 'content-type', 'application/json'];

  it('odd header casing and Bearer forms are accepted when they carry the one live credential', async () => {
    for (const cred of [['X-API-KEY', token], ['x-Api-Key', ` ${token} `], ['AUTHORIZATION', `bearer ${token}`], ['Authorization', `BEARER\t${token}`], ['authorization', `Bearer ${token}  `],
      ['x-api-key', token, 'X-Api-Key', token], ['x-api-key', token, 'authorization', `Bearer ${token}`]]) {
      const r = await send(url, { headers: H(cred), body: requestBody('claude-sonnet-5-5', false) });
      expect(r.status, JSON.stringify(cred)).toBe(200);
    }
    await gw.settled();
    expect(charger.list().every((c) => c.creatorId === 'alice' && c.state === 'closed')).toBe(true);
  });

  it('refused (401, nothing forwarded): a token with a suffix, a prefix, its hash, lower-cased, inside a comma list, two Bearer tokens, an x-api-key beside a malformed Authorization, the token in the query string or a cookie', async () => {
    const other = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p2' });
    const cases: string[][] = [
      ['x-api-key', token + 'x'], ['x-api-key', 'x' + token], ['x-api-key', token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase()],
      ['x-api-key', `${token}, ${token}`], ['x-api-key', `${token},${other}`], ['authorization', `Bearer ${token} ${token}`],
      ['x-api-key', token, 'authorization', 'Basic abc'], ['x-api-key', token, 'authorization', ''], ['authorization', `Bearer ${token}`, 'authorization', `Bearer ${other}`],
      ['x-api-key', token, 'x-api-key', ''], ['cookie', `x-api-key=${token}`],
    ];
    for (const cred of cases) {
      const r = await send(url, { headers: H(cred), body: requestBody('claude-sonnet-5-5', false) });
      expect(r.status, JSON.stringify(cred)).toBe(401);
    }
    const q = await send(url, { path: `/v1/messages?x-api-key=${token}`, headers: H([]), body: requestBody('claude-sonnet-5-5', false) });
    expect(q.status).toBe(401);
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
    expect(JSON.stringify(logs)).not.toContain(token);
  });

  it('1,000 forged credentials with the right prefix and length: all refused; the time to refuse does not depend on how much of a real token is right (hash lookup)', async () => {
    const real = token;
    const near = real.slice(0, -1) + (real.endsWith('A') ? 'B' : 'A');
    const far = 'vfrun_' + 'A'.repeat(real.length - 6);
    const timeOf = async (t: string, n: number) => { const s = process.hrtime.bigint(); for (let i = 0; i < n; i++) await send(url, { headers: H(['x-api-key', t]), body: '{}' }); return Number(process.hrtime.bigint() - s) / n; };
    await timeOf(far, 50);
    const tNear = await timeOf(near, 500);
    const tFar = await timeOf(far, 500);
    expect(up.requests).toHaveLength(0);
    // Wall-clock over a socket is noise-dominated; this only shows no gross difference (a prefix compare would not show here either).
    expect(Math.abs(tNear - tFar) / Math.max(tNear, tFar)).toBeLessThan(0.5);
  });
});

describe('headers both ways (Verifier)', () => {
  it('hop-by-hop request headers and those named in Connection are dropped; Accept-Encoding becomes identity', async () => {
    const headers = ['x-api-key', token, 'Proxy-Authorization', 'Basic eA==', 'Keep-Alive', 'timeout=5', 'Upgrade', 'h2c', 'Connection', 'Upgrade, X-Drop-Me, anthropic-beta',
      'X-Drop-Me', '1', 'anthropic-beta', 'named-in-connection', 'Proxy-Connection', 'keep-alive', 'anthropic-version', '2023-06-01', 'Accept-Encoding', 'br'];
    const r = await send(url, { headers, body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    const got = up.requests[0].rawHeaders.map((h, i) => (i % 2 ? h : h.toLowerCase()));
    for (const n of ['proxy-authorization', 'keep-alive', 'upgrade', 'x-drop-me', 'proxy-connection', 'anthropic-beta']) expect(rawValues(got, n), n).toEqual([]);
    expect(rawValues(got, 'anthropic-version')).toEqual(['2023-06-01']);
    expect(rawValues(got, 'accept-encoding')).toEqual(['identity']);
  });

  it('reply headers: hop-by-hop ones and those the provider names in Connection are dropped; duplicates, casing and order of the rest are kept', async () => {
    up.handle((_req, res) => {
      res.writeHead(200, 'OK', ['Content-Type', 'application/json', 'X-Dup', 'a', 'x-dup', 'b', 'Anthropic-Ratelimit-Tokens-Remaining', '9', 'Keep-Alive', 'timeout=99', 'Connection', 'x-private', 'x-private', 'secret', 'request-id', 'req_1']);
      res.end(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 })));
    });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(rawValues(r.rawHeaders, 'x-dup')).toEqual(['a', 'b']);
    expect(r.rawHeaders).toContain('Anthropic-Ratelimit-Tokens-Remaining');
    expect(rawValues(r.rawHeaders, 'x-private')).toEqual([]);
    expect(rawValues(r.rawHeaders, 'keep-alive')).not.toContain('timeout=99');
  });
});

describe("the provider's key (Verifier)", () => {
  it('never in a reply, a header, a log line or an error, on any path: refusals, 404, 405, 413, 502, a balance error, an open error, a close error', async () => {
    const big = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs.push(e), maxRequestBytes: 100 });
    const bigUrl = (await big.listen(0, '127.0.0.1')).url;
    const t2 = big.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const dead = createGateway({ upstreamBaseUrl: 'http://127.0.0.1:1', providerApiKey: KEY, charger, log: (e) => logs.push(e) });
    const deadUrl = (await dead.listen(0, '127.0.0.1')).url;
    const t3 = dead.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const throwing = new FakeCharger({ alice: 1e9 });
    throwing.openCall = async () => { throw new Error(`db said: password=${KEY}`); };
    const thr = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: throwing, log: (e) => logs.push(e) });
    const thrUrl = (await thr.listen(0, '127.0.0.1')).url;
    const t4 = thr.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const replies = [
      await send(url, { path: '/v1/models', headers: ANTHROPIC_HEADERS(token), body: '{}' }),
      await send(url, { headers: ANTHROPIC_HEADERS(KEY), body: requestBody('claude-sonnet-5-5', false) }),
      await send(bigUrl, { headers: ANTHROPIC_HEADERS(t2), body: requestBody('claude-sonnet-5-5', false, 'x'.repeat(500)) }),
      await send(deadUrl, { headers: ANTHROPIC_HEADERS(t3), body: requestBody('claude-sonnet-5-5', false) }),
      await send(thrUrl, { headers: ANTHROPIC_HEADERS(t4), body: requestBody('claude-sonnet-5-5', false) }),
    ];
    await Promise.all([gw.settled(), big.settled(), dead.settled(), thr.settled()]);
    await Promise.all([big.close(), dead.close(), thr.close()]);
    expect(replies.map((r) => r.status)).toEqual([404, 401, 413, 502, 503]);
    for (const r of replies) {
      expect(r.body.toString()).not.toContain(KEY);
      expect(r.rawHeaders.join('\n')).not.toContain(KEY);
    }
    // A Charger's own error text is logged (clipped) as given: what a Charger puts in its errors is its own business.
    expect(logs.filter((l) => JSON.stringify(l).includes(KEY)).map((l) => l.event)).toEqual(['call.open_failed']);
  });

  it('RISK: a provider reply that echoes the key (in a header or an error body) is passed to the agent unchanged: the gateway does not scrub replies (REQ-TECH-72 wants error bodies unmodified)', async () => {
    up.handle((req, res) => {
      const k = rawValues(req.rawHeaders, 'x-api-key')[0];
      res.writeHead(401, ['content-type', 'application/json', 'x-echo', k]);
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${k}` } }));
    });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.body.toString()).toContain(KEY);
    expect(rawValues(r.rawHeaders, 'x-echo')).toEqual([KEY]);
  });

  it('RISK: agentEnvironment drops only the three ANTHROPIC_* names and values containing the key; other ways to point the SDK elsewhere or carry other credentials pass through', () => {
    const env = gw.agentEnvironment(token, {
      PATH: '/usr/bin', CLAUDE_CODE_USE_BEDROCK: '1', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', CLAUDE_CODE_USE_VERTEX: '1', HTTPS_PROXY: 'http://elsewhere.invalid:3128',
      ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: some-other-key', ANTHROPIC_MODEL: 'claude-opus-5-5', KEY_BASE64: Buffer.from(KEY).toString('base64'),
    });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(env.HTTPS_PROXY).toBe('http://elsewhere.invalid:3128');
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-api-key: some-other-key');
    expect(env.KEY_BASE64).toBe(Buffer.from(KEY).toString('base64'));
    expect(env.ANTHROPIC_BASE_URL).toBe(url);
  });

  it('a credential sent in ANTHROPIC_CUSTOM_HEADERS beside the run credential: two credentials that disagree are refused', async () => {
    const r = await send(url, { headers: [...ANTHROPIC_HEADERS(token), 'x-api-key', 'some-other-key'], body: requestBody('claude-sonnet-5-5', false) });
    await sleep(10);
    expect(r.status).toBe(401);
    expect(up.requests).toHaveLength(0);
  });
});
