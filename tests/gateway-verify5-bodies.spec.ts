// Verifier (docs/ORCHESTRATION.md, role 3), fix-rounds pass, 2026-12-04: lib/gateway's request bodies after fe411a6
// (the credential checked before any body byte is read; per-creator and total budgets on bodies being received; the
// 30 s wait then 429; the 120 s body deadline; large bodies checked in worker threads). Report:
// docs/verification/fix-rounds-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's words
// but that a reader would not expect. The rest pass and record attacks that were refused. Nothing talks to a real
// provider: the stand-in upstream of tests/helpers/gateway.ts, or the discarding one of gateway-verify5-child.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { startUpstream, messageJson, wireUsage, jsonReply, requestBody, sleep, FakeCharger, type Upstream } from './helpers/gateway';
import { createGateway, type GatewayOptions } from '../lib/gateway';
import { gatewayError } from '../lib/gateway/refusal';

const KEY = 'sk-ant-verify5-bodies-0000';
const MiB = 2 ** 20;
const MODEL = 'claude-sonnet-5-5';
let up: Upstream;
beforeAll(async () => {
  up = await startUpstream();
  up.handle(jsonReply(messageJson(MODEL, wireUsage({ input: 10, output: 1 }))));
});
afterAll(async () => { await up?.close(); });

async function gateway(more: Partial<GatewayOptions> = {}, balances: Record<string, number> = { alice: 1e12, bob: 1e12, carol: 1e12 }) {
  const charger = new FakeCharger(balances);
  const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, ...more });
  const url = (await g.listen(0, '127.0.0.1')).url;
  const tok = (c: string) => g.issueRunCredential({ creatorId: c, projectId: `p-${c}` });
  return { g, url, charger, tok, port: Number(new URL(url).port) };
}

/** A /v1/messages body of about `bytes` bytes whose message text is `fill` repeated (valid JSON). */
function bodyOf(bytes: number, fill = 'a', extra: Record<string, unknown> = {}): Buffer {
  const head = JSON.stringify({ model: MODEL, max_tokens: 5, ...extra, messages: [{ role: 'user', content: '' }] });
  const room = bytes - Buffer.byteLength(head);
  const unit = JSON.stringify(fill).slice(1, -1);
  const reps = Math.max(0, Math.floor(room / Buffer.byteLength(unit)));
  return Buffer.from(head.replace('"content":""', `"content":"${unit.repeat(reps)}"`));
}

/** POST with a declared length; sends `send` bytes of `body` now (all by default) and keeps the rest back. */
function post(url: string, token: string | null, body: Buffer, o: { send?: number; path?: string; chunked?: boolean } = {}) {
  const u = new URL(o.path ?? '/v1/messages', url);
  const started = Date.now();
  let req!: http.ClientRequest;
  const done = new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; ms: number }>((resolve) => {
    const headers: Record<string, string> = { 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    if (token) headers['x-api-key'] = token;
    if (!o.chunked) headers['content-length'] = String(body.length);
    else headers['transfer-encoding'] = 'chunked';
    req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname + u.search, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString(), ms: Date.now() - started }));
      res.on('error', () => resolve({ status: -1, headers: {}, text: '', ms: Date.now() - started }));
    });
    req.on('error', () => resolve({ status: -2, headers: {}, text: '', ms: Date.now() - started }));
    const n = o.send ?? body.length;
    if (o.send === 0) req.flushHeaders();
    else if (n >= body.length) req.end(body);
    else req.write(body.subarray(0, n));
  });
  return { done, req };
}

async function until(f: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return true; await sleep(20); }
  return f();
}

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fix-rounds: a request the gateway refuses from its headers has none of its body read', () => {
  /** Streams a declared 256 MiB body as fast as the socket takes it; returns how many bytes the socket handed on. */
  async function pushBody(port: number, headerLines: string[], seconds: number): Promise<{ accepted: number; closed: boolean; status: string }> {
    const sock = net.connect(port, '127.0.0.1');
    await new Promise<void>((r) => sock.once('connect', () => r()));
    let status = '';
    let closed = false;
    sock.on('data', (d) => { if (!status) status = d.toString('latin1').split('\r\n')[0]; });
    sock.on('close', () => { closed = true; });
    sock.on('error', () => { closed = true; });
    sock.write([(headerLines[0].includes(' ') ? headerLines[0] : 'POST ' + headerLines[0]) + ' HTTP/1.1', 'Host: 127.0.0.1', 'content-type: application/json', `content-length: ${256 * MiB}`, ...headerLines.slice(1), '', ''].join('\r\n'));
    const chunk = Buffer.alloc(MiB, 0x61);
    const end = Date.now() + seconds * 1000;
    let written = 0;
    while (!closed && Date.now() < end && written < 256 * MiB) {
      if (sock.write(chunk)) written += chunk.length;
      else { written += chunk.length; await Promise.race([new Promise((r) => sock.once('drain', r)), sleep(100)]); }
    }
    const accepted = sock.bytesWritten - sock.writableLength;
    sock.destroy();
    return { accepted, closed, status };
  }

  it('no credential, a wrong one, a wrong path or a wrong method (with a valid credential): answered from the headers with Connection: close; the client could hand on only what the kernel buffers take (well under 32 MiB of a 256 MiB body), the gateway never counts a byte of it as held, and the next request is served', async () => {
    const { g, port, tok, url } = await gateway();
    try {
      const t = tok('alice');
      const cases = {
        none: ['/v1/messages'],
        wrong: ['/v1/messages', 'x-api-key: vfr_not_a_credential_000000000000000'],
        path: ['/v1/models', `x-api-key: ${t}`],
        method: ['PUT /v1/messages', `x-api-key: ${t}`],
      };
      const out: Record<string, { accepted: number; closed: boolean; status: string }> = {};
      for (const [k, h] of Object.entries(cases)) out[k] = await pushBody(port, h, 3);
      const seen = JSON.stringify(out);
      for (const r of Object.values(out)) {
        expect(r.status, seen).toMatch(/^HTTP\/1\.1 (401|404|405)/);
        expect(r.accepted, seen).toBeLessThan(32 * MiB);
      }
      expect(g.stats().peakRequestBodyBytes, seen).toBe(0);
      expect(up.requests.filter((r) => r.body.length > MiB)).toHaveLength(0);
      const ok = await post(url, t, Buffer.from(requestBody(MODEL, false))).done;
      expect(ok.status).toBe(200);
    } finally {
      await g.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fix-rounds: the budgets on bodies being received (G4-1 as fixed)', () => {
  const small = () => Buffer.from(requestBody(MODEL, false));
  const opts = { maxRequestBytes: MiB, requestBodyCreatorBytes: 2 * MiB, requestBodyTotalBytes: 4 * MiB, requestBodyWaitMs: 800, requestBodyTimeoutMs: 3_000 };

  it('a creator whose declared bodies hold their whole budget (two 1 MiB Content-Lengths, not one byte sent) delays only their own next request, which waits requestBodyWaitMs and is refused 429 x-should-retry: false with nothing forwarded; another creator is served at once; past requestBodyTimeoutMs the held bodies are refused 408 and every byte is given back', async () => {
    const { g, url, tok, charger } = await gateway(opts);
    try {
      const before = up.requests.length;
      const loris = [post(url, tok('alice'), Buffer.alloc(MiB, 0x20), { send: 0 }), post(url, tok('alice'), Buffer.alloc(MiB, 0x20), { send: 0 })];
      expect(await until(() => g.stats().requestBodyBytes === 2 * MiB, 2_000)).toBe(true);
      const [own, other] = await Promise.all([post(url, tok('alice'), small()).done, post(url, tok('bob'), small()).done]);
      expect(other.status).toBe(200);
      expect(other.ms).toBeLessThan(500);
      expect(own.status).toBe(429);
      expect(own.headers['x-should-retry']).toBe('false');
      expect(own.headers.connection).toBe('close');
      expect(own.ms).toBeGreaterThanOrEqual(750);
      expect(JSON.parse(own.text).error.type).toBe('rate_limit_error');
      const held = await Promise.all(loris.map((l) => l.done));
      expect(held.map((h) => [h.status, h.headers['x-should-retry']])).toEqual([[408, 'false'], [408, 'false']]);
      expect(g.stats().requestBodyBytes).toBe(0);
      expect(up.requests.length - before).toBe(1); // bob's only
      expect(charger.list().map((c) => c.creatorId)).toEqual(['bob']);
    } finally {
      await g.close();
    }
  }, 30_000);

  it('RISK: two creators each at their own bound fill the total (here 2 + 2 of 4 MiB; at the defaults 128 + 128 of 256 MiB): every other creator\'s request with a body then waits requestBodyWaitMs and is refused 429 (not retried by the SDK), nothing forwarded or charged, so the third creator\'s turn fails. A declared Content-Length holds its bytes with nothing sent until requestBodyTimeoutMs (120 s at the defaults), and the holder may reconnect at once. It needs two valid run credentials (each lives only in an agent\'s own process)', async () => {
    const { g, url, tok, charger } = await gateway(opts);
    try {
      const loris = ['alice', 'alice', 'carol', 'carol'].map((c) => post(url, tok(c), Buffer.alloc(MiB, 0x20), { send: 0 }));
      expect(await until(() => g.stats().requestBodyBytes === 4 * MiB, 2_000)).toBe(true);
      const third = await post(url, tok('bob'), small()).done;
      expect(third.status).toBe(429);
      expect(third.headers['x-should-retry']).toBe('false');
      expect(charger.list()).toHaveLength(0);
      for (const l of loris) l.req.destroy();
      expect(await until(() => g.stats().requestBodyBytes === 0 && g.stats().bodiesWaiting === 0, 2_000)).toBe(true);
      expect((await post(url, tok('bob'), small()).done).status).toBe(200);
    } finally {
      await g.close();
    }
  }, 30_000);

  it('a chunked body (no length) sent slowly is refused 408 at requestBodyTimeoutMs, one past maxRequestBytes 413 as soon as it passes it; a client that leaves while its body waits for room leaves no waiter and no bytes held; nothing forwarded', async () => {
    const { g, url, tok } = await gateway({ ...opts, requestBodyTimeoutMs: 1_000 });
    try {
      const before = up.requests.length;
      // slow chunked
      const slow = post(url, tok('alice'), Buffer.alloc(0), { chunked: true, send: 0 });
      const drip = setInterval(() => { try { slow.req.write(Buffer.alloc(1024, 0x20)); } catch { /* closed */ } }, 100);
      const r = await slow.done;
      clearInterval(drip);
      expect(r.status).toBe(408);
      // chunked past the bound
      const big = post(url, tok('alice'), Buffer.alloc(0), { chunked: true, send: 0 });
      for (let i = 0; i < 20 && !big.req.destroyed; i++) { big.req.write(Buffer.alloc(128 * 1024, 0x20)); await sleep(5); }
      expect((await big.done).status).toBe(413);
      // a waiter that leaves
      const holders = [post(url, tok('alice'), Buffer.alloc(MiB, 0x20), { send: 0 }), post(url, tok('alice'), Buffer.alloc(MiB, 0x20), { send: 0 })];
      await until(() => g.stats().requestBodyBytes === 2 * MiB, 2_000);
      const waiter = post(url, tok('alice'), Buffer.alloc(512 * 1024, 0x20), { send: 0 });
      expect(await until(() => g.stats().bodiesWaiting === 1, 2_000)).toBe(true);
      waiter.req.destroy();
      // gone when the client leaves, not only at requestBodyWaitMs (800 ms here)
      expect(await until(() => g.stats().bodiesWaiting === 0, 300)).toBe(true);
      for (const h of holders) h.req.destroy();
      expect(await until(() => g.stats().requestBodyBytes === 0, 3_000)).toBe(true);
      expect(up.requests.length).toBe(before);
    } finally {
      await g.close();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fix-rounds: what is checked is what is forwarded (G4-2 as fixed)', () => {
  it('bodies just under, at and over offThreadBodyBytes, with a declared length or chunked, with every kind of character (escapes, surrogate pairs, NUL escapes, three-byte letters), and a count_tokens body: the bytes the stand-in upstream receives are exactly the client\'s, and the large ones went through a worker thread', async () => {
    const { g, url, tok } = await gateway({ offThreadBodyBytes: MiB });
    try {
      const fills = ['a', 'é漢\u{1F600}', '\\"\n\t\u0000</x>', '{"k":[1,2]}'];
      const cases: { b: Buffer; chunked: boolean; path?: string }[] = [];
      for (const [i, size] of [MiB - 1, MiB, MiB + 1, 5 * MiB + 7].entries()) {
        const b = bodyOf(size, fills[i % fills.length]);
        cases.push({ b, chunked: false }, { b, chunked: true });
      }
      cases.push({ b: bodyOf(2 * MiB, 'é'), chunked: false, path: '/v1/messages/count_tokens' });
      const before = up.requests.length;
      for (const c of cases) {
        const p = post(url, tok('alice'), c.b, { chunked: c.chunked, path: c.path, send: c.chunked ? 0 : undefined });
        if (c.chunked) { for (let o = 0; o < c.b.length; o += 300_001) p.req.write(c.b.subarray(o, o + 300_001)); p.req.end(); }
        const r = await p.done;
        expect(r.status, `${c.b.length} ${c.chunked}`).toBe(200);
      }
      const got = up.requests.slice(before);
      expect(got).toHaveLength(cases.length);
      for (const [i, c] of cases.entries()) {
        expect(createHash('sha256').update(got[i].body).digest('hex'), `case ${i}`).toBe(createHash('sha256').update(c.b).digest('hex'));
      }
      // the bodies of at least 1 MiB on /v1/messages (count_tokens is not checked)
      expect(g.stats().bodiesCheckedOffThread).toBe(cases.filter((c) => !c.path && c.b.length >= MiB).length);
    } finally {
      await g.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fix-rounds: the check on what a worker thread sends back (projectForCheck)', () => {
  it('a server tool with no price at index 11, 5,000 and 9,999 of `tools` (the last one checked) is refused 400 on the main thread and in a worker thread alike; 10,001 tools are refused; nothing forwarded', async () => {
    const { g, url, tok } = await gateway({ offThreadBodyBytes: MiB });
    try {
      const before = up.requests.length;
      const tools = (n: number, at: number) => Array.from({ length: n }, (_, i) => (i === at ? { type: 'code_execution_20250825', name: 'code_execution' } : { name: `t${i}`, input_schema: { type: 'object' } }));
      const cases: [number, number][] = [[12, 11], [5_001, 5_000], [10_000, 9_999]];
      for (const [n, at] of cases) {
        for (const pad of [0, MiB]) {
          const b = Buffer.from(JSON.stringify({ model: MODEL, max_tokens: 5, tools: tools(n, at), messages: [{ role: 'user', content: 'x'.repeat(pad) }] }));
          const r = await post(url, tok('alice'), b).done;
          expect([n, at, pad, r.status, JSON.parse(r.text).error?.message], r.text).toEqual([n, at, pad, 400, expect.stringContaining(`tools[${at}]`)]);
        }
      }
      const many = Buffer.from(JSON.stringify({ model: MODEL, max_tokens: 5, tools: tools(10_001, -1), messages: [{ role: 'user', content: 'x' }] }));
      expect((await post(url, tok('alice'), many).done).status).toBe(400);
      expect(up.requests.length).toBe(before);
      expect(g.stats().bodiesCheckedOffThread).toBeGreaterThanOrEqual(cases.length);
    } finally {
      await g.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fix-rounds: the refusals the real Agent SDK gets for a body (0.3.336, a stand-in provider)', () => {
  async function runSdk(env2: Record<string, string>, home: string) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000);
    const retries: number[] = [];
    let result: { subtype?: string; is_error?: boolean; api_error_status?: number } = {};
    try {
      for await (const m of query({ prompt: 'Say hi.', options: { model: MODEL, systemPrompt: 'Be brief.', tools: [], settingSources: [], maxTurns: 1, env: env2, cwd: path.join(home, 'work'), abortController: ac, strictMcpConfig: true, title: 'x' } as never })) {
        const mm = m as { type: string; subtype?: string; attempt?: number };
        if (mm.type === 'system' && mm.subtype === 'api_retry') retries.push(mm.attempt!);
        if (mm.type === 'result') result = m as never;
      }
    } catch { /* query() throws after an error result (the probe) */ } finally {
      clearTimeout(timer);
    }
    return { retries, result };
  }
  const homeDir = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gw5-sdk-'));
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, 'work'));
    return home;
  };

  it('the gateway\'s 429 for no room under the creator\'s budget (x-should-retry: false) is not retried: one refused request, nothing forwarded or charged, the run ends is_error with status 429', async () => {
    // the creator's budget filled by one declared body that never arrives; the SDK's request then has no room
    const { g, url, tok, charger } = await gateway({ maxRequestBytes: 512 * 1024, requestBodyCreatorBytes: 512 * 1024, requestBodyTotalBytes: MiB, requestBodyWaitMs: 300, requestBodyTimeoutMs: 60_000 });
    const home = homeDir();
    const holder = post(url, tok('alice'), Buffer.alloc(512 * 1024, 0x20), { send: 0 });
    try {
      await until(() => g.stats().requestBodyBytes === 512 * 1024, 2_000);
      const before = up.requests.length;
      const t = tok('alice');
      const env2 = g.agentEnvironment(t, { PATH: process.env.PATH!, LANG: 'C.UTF-8', HOME: home }, { CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ENABLE_TOOL_SEARCH: 'false' });
      const r = await runSdk(env2, home);
      expect(r.retries).toEqual([]);
      expect(r.result.is_error).toBe(true);
      expect(r.result.api_error_status).toBe(429);
      expect(g.stats().bodiesRefused).toBe(1);
      expect(up.requests.length).toBe(before);
      expect(charger.list()).toHaveLength(0);
    } finally {
      holder.req.destroy();
      await g.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it('the gateway\'s 408 (body too slow) and 503 (body could not be checked), as the gateway writes them (x-should-retry: false, Connection: close), are not retried by the SDK: one request each', async () => {
    for (const [status, type] of [[408, 'request_timeout'], [503, 'api_error']] as const) {
      let n = 0;
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (req.url?.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); return; }
          n++;
          const r = gatewayError(status, type, 'test', false);
          res.writeHead(r.status, { ...r.headers, connection: 'close' });
          res.end(r.body);
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const home = homeDir();
      try {
        const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
        const env2: Record<string, string> = { PATH: process.env.PATH!, LANG: 'C.UTF-8', HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ENABLE_TOOL_SEARCH: 'false', ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'vfr_test_000000000000000000000000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
        const r = await runSdk(env2, home);
        expect({ status, retries: r.retries, n }).toEqual({ status, retries: [], n: 1 });
        expect(r.result.is_error).toBe(true);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// A gateway in a child process at its defaults (64 MiB a body, 128 MiB a creator, 256 MiB in all, 2 check workers),
// its upstream discarding: memory, threads, event loop and another creator's stream under many large bodies at once.
interface Child { url: string; tokens: string[]; pid: number; mem(): Promise<{ rssMiB: number; threads: number; lagMaxMs: number; stats: Record<string, number>; upstream: { requests: number; bytes: number } }>; kill(): void }
async function startChild(tokens: number, options: Record<string, unknown> = {}): Promise<Child> {
  const proc: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/gateway-verify5-child.ts'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TOKENS: String(tokens), GW_OPTIONS: JSON.stringify(options) } });
  const rl = readline.createInterface({ input: proc.stdout! });
  const queue: string[] = [];
  let waiter: ((l: string) => void) | null = null;
  rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else queue.push(l); });
  const next = () => new Promise<string>((r) => { const l = queue.shift(); if (l !== undefined) r(l); else waiter = r; });
  const first = JSON.parse(await next());
  return { ...first, pid: proc.pid!, mem: async () => { proc.stdin!.write('mem\n'); return JSON.parse(await next()); }, kill: () => { proc.kill('SIGKILL'); } };
}
/** A stream to another creator: the longest gap between two of its chunks. */
function victimStream(url: string, token: string) {
  const u = new URL('/v1/messages?victim=1', url);
  const body = Buffer.from(requestBody(MODEL, true));
  return new Promise<{ status: number; maxGapMs: number }>((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname + u.search, agent: false, headers: { 'x-api-key': token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => {
      let last = Date.now();
      let maxGapMs = 0;
      res.on('data', () => { const n = Date.now(); maxGapMs = Math.max(maxGapMs, n - last); last = n; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, maxGapMs }));
    });
    req.on('error', () => resolve({ status: -2, maxGapMs: 0 }));
    req.end(body);
  });
}

describe('gateway fix-rounds: many large bodies at once (a gateway in its own process, at its defaults)', () => {
  const loads = [
    { name: '8 x 60 MiB, one creator', n: 8, size: 60 * MiB, creators: 1 },
    { name: '64 x 8 MiB, one creator', n: 64, size: 8 * MiB, creators: 1 },
    { name: '64 x 8 MiB, 64 creators', n: 64, size: 8 * MiB, creators: 64 },
    { name: '500 x 2 MiB, 500 creators', n: 500, size: 2 * MiB, creators: 500 },
  ];
  for (const L of loads) {
    it(`${L.name}: the gateway's memory stays near its budget, its threads at two check workers, its event loop and another creator's stream are not held; the bodies that cannot wait are refused 429, none leaked; another creator's large body is let through`, async () => {
      const c = await startChild(L.creators + 1);
      try {
        const victimTok = c.tokens[L.creators];
        const base = await c.mem();
        const body = bodyOf(L.size, '\\"'); // the scan's worst case measured by the fourth pass
        const victim = victimStream(c.url, victimTok);
        await sleep(200);
        const started = Date.now();
        const sends = Array.from({ length: L.n }, (_, i) => post(c.url, c.tokens[i % L.creators], body).done);
        let peak = base.rssMiB;
        let threads = base.threads;
        let lag = 0;
        const sampler = (async () => { while (Date.now() - started < 120_000) { const m = await c.mem(); peak = Math.max(peak, m.rssMiB); threads = Math.max(threads, m.threads); lag = Math.max(lag, m.lagMaxMs); if (m.stats.requestBodyBytes === 0 && m.stats.bodiesWaiting === 0 && Date.now() - started > 1000) break; await sleep(200); } })();
        // another creator's own large body, sent while the flood is under way
        await sleep(300);
        const otherLarge = await post(c.url, victimTok, bodyOf(4 * MiB, 'a')).done;
        const rs = await Promise.all(sends);
        await sampler;
        const v = await victim;
        const end = await c.mem();
        const statuses: Record<string, number> = {};
        for (const r of rs) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        const seen = JSON.stringify({ load: L.name, statuses, peakRssMiB: peak, baseRssMiB: base.rssMiB, threads, lagMaxMs: lag, victimMaxGapMs: v.maxGapMs, otherLarge: [otherLarge.status, otherLarge.ms], seconds: (Date.now() - started) / 1000, stats: end.stats });
        console.log('gateway fix-rounds load:', seen);
        expect(Object.keys(statuses).every((s) => s === '200' || s === '429'), seen).toBe(true);
        expect(end.stats.requestBodyBytes, seen).toBe(0);
        expect(end.stats.bodiesWaiting, seen).toBe(0);
        expect(end.stats.peakRequestBodyBytes, seen).toBeLessThanOrEqual(256 * MiB);
        expect(peak - base.rssMiB, seen).toBeLessThan(1536);
        expect(threads - base.threads, seen).toBeLessThanOrEqual(2);
        expect(v.status, seen).toBe(200);
        expect(v.maxGapMs, seen).toBeLessThan(500);
        expect(otherLarge.status, seen).toBe(200);
      } finally {
        c.kill();
      }
    }, 240_000);
  }
});
