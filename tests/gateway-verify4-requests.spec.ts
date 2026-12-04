// Verifier (docs/ORCHESTRATION.md, role 3), fourth pass, 2026-12-04: lib/gateway after 4a63054 (the request scan
// bounded by depth and value count, the guard around each request, run credentials carrying a kind).
// Report: docs/verification/credits-gateway-4-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused. Nothing talks to a real provider.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import net from 'node:net';
import http from 'node:http';
import readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import { createGateway, type Gateway } from '../lib/gateway';
import { scanJson, MAX_JSON_DEPTH, MAX_JSON_VALUES } from '../lib/gateway/json';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, ANTHROPIC_HEADERS, requestBody, sleep, type Upstream } from './helpers/gateway';

const KEY = 'sk-ant-verify4-requests-000000';
const MiB = 2 ** 20;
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
  charger = new FakeCharger({ alice: 1e12, bob: 1e12 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
  token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
});

const post = (body: string | Buffer, tok = token) => send(url, { headers: ANTHROPIC_HEADERS(tok), body });
const HEAD = '"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"x"}]';

/** The Verifier's own count: every key, string, number, literal, object and array is one. */
function countValues(v: unknown): number {
  if (Array.isArray(v)) return 1 + v.reduce((n: number, x) => n + countValues(x), 0);
  if (v !== null && typeof v === 'object') return 1 + Object.entries(v).reduce((n, [, x]) => n + 1 + countValues(x), 0);
  return 1;
}
function depthOf(v: unknown): number {
  if (Array.isArray(v)) return 1 + Math.max(0, ...v.map(depthOf));
  if (v !== null && typeof v === 'object') return 1 + Math.max(0, ...Object.values(v).map(depthOf));
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: the bounded request scan (lib/gateway/json.ts) at its limits', () => {
  it('at the defaults: nesting of exactly 64 levels and exactly 1,000,000 keys and values are forwarded byte for byte; 65 levels and 1,000,001 values are refused 400 with nothing recorded or forwarded', async () => {
    expect([MAX_JSON_DEPTH, MAX_JSON_VALUES]).toEqual([64, 1_000_000]);
    const nested = (levels: number) => `{${HEAD},"metadata":{"a":${'['.repeat(levels - 2)}${']'.repeat(levels - 2)}}}`;
    const base = `{${HEAD},"metadata":{"a":[]}}`;
    const baseCount = countValues(JSON.parse(base));
    const wide = (values: number) => `{${HEAD},"metadata":{"a":[${Array(values - baseCount).fill('0').join(',')}]}}`;
    expect(depthOf(JSON.parse(nested(64)))).toBe(64);
    expect(depthOf(JSON.parse(nested(65)))).toBe(65);
    expect(countValues(JSON.parse(wide(1_000_000)))).toBe(1_000_000);
    expect(countValues(JSON.parse(wide(1_000_001)))).toBe(1_000_001);
    const ok = [nested(64), wide(1_000_000)];
    for (const b of ok) expect((await post(b)).status).toBe(200);
    for (const b of [nested(65), wide(1_000_001)]) {
      const r = await post(b);
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body.toString()).error.type).toBe('invalid_request_error');
    }
    await gw.settled();
    expect(up.requests.map((q) => q.body.toString())).toEqual(ok);
    expect(charger.list().map((c) => c.state)).toEqual(['closed', 'closed']);
  });

  it('brackets, braces, quotes and backslashes inside strings and keys are not counted as nesting or values, and keys spelled with escapes are compared decoded: the scan agrees with the Verifier\'s own count on 2,000 random documents', () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const nasty = ['[', ']', '{', '}', '"', '\\', ':', ',', 'a', '\n', 'é', '😀', ' ', ' '];
    const str = () => Array.from({ length: rnd(8) }, () => nasty[rnd(nasty.length)]).join('');
    const gen = (d: number): unknown => {
      const k = d > 8 ? rnd(3) : rnd(6);
      if (k === 0) return str();
      if (k === 1) return rnd(2) ? rnd(1000) - 500 : [true, false, null][rnd(3)];
      if (k === 2) return rnd(1000) / 7;
      if (k === 3 || k === 4) { const o: Record<string, unknown> = {}; for (let i = rnd(5); i > 0; i--) o[str() + i] = gen(d + 1); return o; }
      return Array.from({ length: rnd(5) }, () => gen(d + 1));
    };
    for (let i = 0; i < 2000; i++) {
      const doc = { model: 'm', x: gen(0) };
      // escape every other non-ASCII character as \uXXXX so the text differs from what JSON.stringify writes
      const text = JSON.stringify(doc).replace(/[^\x00-\x7f]/g, (c) => (rnd(2) ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c));
      const n = countValues(doc);
      const d = depthOf(doc);
      expect(scanJson(text, { maxValues: n, maxDepth: d }), text).toEqual({ ok: true, duplicate: null });
      expect(scanJson(text, { maxValues: n - 1, maxDepth: d }).ok, text).toBe(false);
      if (d > 1) expect(scanJson(text, { maxValues: n, maxDepth: d - 1 }).ok, text).toBe(false);
    }
  });

  it('a long conversation of the shapes the Agent SDK sends (2,500 turns of thinking, tool_use with nested input, tool_result with text, cache_control, 60 tools with JSON schemas, context_management) is far inside both bounds and is forwarded unchanged', async () => {
    const tools = Array.from({ length: 60 }, (_, i) => ({ name: `mcp__viralfarm__t${i}`, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'array', items: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'string' } } } } } } }, required: ['a'], additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#' } }));
    const messages: unknown[] = [{ role: 'user', content: [{ type: 'text', text: 'Make a video.' }] }];
    for (let i = 0; i < 2500; i++) {
      messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'tool_use', id: `toolu_${i}`, name: 'mcp__viralfarm__t1', input: { a: [{ b: { c: 'scene {"x":[1,2]}' } }, { b: { c: '\\"' } }] } }] });
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: [{ type: 'text', text: 'ok '.repeat(50), cache_control: i === 2499 ? { type: 'ephemeral' } : undefined }] }] });
    }
    const body = JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 64000, stream: false, system: [{ type: 'text', text: 'You are a video agent.' }], tools, messages, thinking: { type: 'adaptive' }, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }, metadata: { user_id: 'u' } });
    const parsed = JSON.parse(body);
    expect(countValues(parsed)).toBeLessThan(200_000);
    expect(depthOf(parsed)).toBeLessThan(16);
    expect((await post(body)).status).toBe(200);
    await gw.settled();
    expect(up.requests[0].body.toString()).toBe(body);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: one request\'s trouble stays that request\'s', () => {
  it('a provider that sends a malformed status line, a control character in a header, a reply ending mid-chunk, a bad chunk size, or a status text Node will not write; a client that resets mid-body; Expect: 100-continue; two pipelined requests; a client header with a control character or a Latin-1 byte: no exception escapes, every recorded call is settled once, and the gateway serves the next request', async () => {
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on('uncaughtException', onErr);
    process.on('unhandledRejection', onErr);
    let mode = '';
    const raw = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', () => {
        if (mode === 'badstatus') s.end('HTTP/1.1 2OO OK\r\ncontent-type: application/json\r\n\r\n{}');
        else if (mode === 'ctlheader') s.end('HTTP/1.1 200 OK\r\nx-a: a\x01b\r\ncontent-length: 2\r\n\r\n{}');
        else if (mode === 'midchunk') { s.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n10\r\nevent: ping\ndat'); setTimeout(() => s.destroy(), 30); }
        else if (mode === 'badchunk') s.end('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\nZZ\r\nxx\r\n0\r\n\r\n');
        else if (mode === 'statusctl') s.end('HTTP/1.1 200 O\x7fK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}');
        else { const b = messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 })); s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(b)}\r\n\r\n${b}`); }
      });
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const g = createGateway({ upstreamBaseUrl: `http://127.0.0.1:${(raw.address() as net.AddressInfo).port}`, providerApiKey: KEY, charger });
    const { port } = await g.listen(0, '127.0.0.1');
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const body = requestBody('claude-sonnet-5-5', false);
    const req = (extra = '') => `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${tok}\r\ncontent-type: application/json\r\n${extra}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    const talk = (write: (s: net.Socket) => void, waitMs = 600) => new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let out = '';
      s.on('data', (d) => (out += d.toString('latin1')));
      s.on('error', () => {});
      s.on('connect', () => write(s));
      setTimeout(() => { s.destroy(); resolve(out); }, waitMs);
    });
    try {
      const statuses: Record<string, string> = {};
      for (const m of ['badstatus', 'ctlheader', 'midchunk', 'badchunk', 'statusctl']) {
        mode = m;
        statuses[m] = (await talk((s) => s.write(req()))).slice(0, 12);
      }
      mode = 'good';
      await talk((s) => { const r = req(); s.write(r.slice(0, r.length - 20)); setTimeout(() => s.resetAndDestroy(), 30); }, 200);
      const cont = await talk((s) => {
        s.write(req('expect: 100-continue\r\n').slice(0, -body.length));
        s.once('data', () => s.write(body));
      });
      const piped = await talk((s) => s.write(req() + req()), 1000);
      const ctl = await talk((s) => s.write(req('x-b: a\x01b\r\n')));
      const latin = await talk((s) => s.write(Buffer.concat([Buffer.from(req('x-b: a\xe9b\r\n').slice(0, -body.length), 'latin1'), Buffer.from(body)])));
      await g.settled();
      expect(statuses).toEqual({ badstatus: 'HTTP/1.1 502', ctlheader: 'HTTP/1.1 502', midchunk: 'HTTP/1.1 200', badchunk: 'HTTP/1.1 200', statusctl: 'HTTP/1.1 200' });
      expect(cont.slice(0, 40), cont).toBe('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK');
      expect(piped.match(/HTTP\/1\.1 \d+/g)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 200']);
      expect(ctl.slice(0, 12), ctl).toBe('HTTP/1.1 400');
      expect(latin.slice(0, 12), latin).toBe('HTTP/1.1 200');
      // five provider faults abandoned (raised); 100-continue, two pipelined, the Latin-1 header: charged; the reset and
      // the control character: nothing recorded
      const states = charger.list().map((c) => c.state);
      expect(states.filter((s) => s === 'abandoned')).toHaveLength(5);
      expect(states.filter((s) => s === 'closed')).toHaveLength(4);
      expect(states).toHaveLength(9);
      expect(errors).toEqual([]);
      expect(g.stats().faults).toBe(0);
      expect((await send(`http://127.0.0.1:${port}`, { headers: ANTHROPIC_HEADERS(tok), body })).status).toBe(200);
    } finally {
      process.off('uncaughtException', onErr);
      process.off('unhandledRejection', onErr);
      await g.close();
      raw.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: what a run credential carries', () => {
  it('the kind is the credential\'s alone: nothing a request sends (a header, a body field, a query) makes a model credential\'s call screening or the reverse; an absent kind is passed as absent (the Charger\'s default, model)', async () => {
    const opened: { kind?: string }[] = [];
    const inner = charger;
    const spy = Object.create(inner) as FakeCharger;
    spy.openCall = async (c) => { opened.push({ kind: (c as { kind?: string }).kind }); return inner.openCall(c); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: spy });
    const u = (await g.listen(0, '127.0.0.1')).url;
    try {
      const plain = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      const model = g.issueRunCredential({ creatorId: 'alice', projectId: 'p', kind: 'model' });
      const screening = g.issueRunCredential({ creatorId: 'alice', projectId: 'p', kind: 'screening' });
      const tryKind = (tok: string, kind: string) => send(u, {
        path: `/v1/messages?kind=${kind}`,
        headers: [...ANTHROPIC_HEADERS(tok), 'x-viralfarm-kind', kind, 'x-kind', kind],
        body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 5, messages: [{ role: 'user', content: 'x' }], metadata: { user_id: 'u', kind } }),
      });
      for (const [tok, k] of [[plain, 'screening'], [model, 'screening'], [screening, 'model']] as const) expect((await tryKind(tok, k)).status).toBe(200);
      await g.settled();
      expect(opened).toEqual([{ kind: undefined }, { kind: 'model' }, { kind: 'screening' }]);
      expect(() => g.issueRunCredential({ creatorId: 'alice', projectId: 'p', kind: 'voice' as 'model' })).toThrow();
    } finally {
      await g.close();
    }
  });

  it('a credential does not survive a gateway restart: the new process answers 401 for it, forwards and records nothing (runs must be issued again)', async () => {
    const old = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    expect((await post(requestBody('claude-sonnet-5-5', false), old)).status).toBe(200);
    await gw.close();
    gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger });
    url = (await gw.listen(0, '127.0.0.1')).url;
    const before = up.requests.length;
    expect((await post(requestBody('claude-sonnet-5-5', false), old)).status).toBe(401);
    expect(up.requests.length).toBe(before);
    expect(charger.list()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A gateway in a child process, to measure its memory and its event loop.
interface Child { url: string; token: string; bobToken: string; mem(): Promise<{ rssMiB: number; heapMiB: number; lagMaxMs: number; calls: number }>; kill(): void }
async function startChild(): Promise<Child> {
  const proc: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/gateway-verify4-child.ts'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = readline.createInterface({ input: proc.stdout! });
  const queue: string[] = [];
  let waiter: ((l: string) => void) | null = null;
  rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else queue.push(l); });
  const next = () => new Promise<string>((r) => { const l = queue.shift(); if (l !== undefined) r(l); else waiter = r; });
  const first = JSON.parse(await next());
  return {
    ...first,
    mem: async () => { proc.stdin!.write('mem\n'); return JSON.parse(await next()); },
    kill: () => { proc.kill('SIGKILL'); },
  };
}
/** Posts `body`; with `hold`, sends all but the last byte and never finishes. Resolves with the status and the longest gap between reply chunks. */
function postRaw(base: string, tok: string, body: Buffer, hold = false): Promise<{ status: number; maxGapMs: number }> {
  const u = new URL('/v1/messages', base);
  return new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname, agent: false, headers: { 'x-api-key': tok, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => {
      let last = Date.now();
      let maxGapMs = 0;
      res.on('data', () => { const n = Date.now(); maxGapMs = Math.max(maxGapMs, n - last); last = n; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, maxGapMs }));
      res.on('error', () => resolve({ status: -1, maxGapMs }));
    });
    req.on('error', () => resolve({ status: -2, maxGapMs: 0 }));
    if (hold) req.write(body.subarray(0, body.length - 1));
    else req.end(body);
  });
}

describe('gateway fourth pass: large bodies, the event loop and memory (a gateway in its own process)', () => {
  // Retitled in the fix-rounds pass: passes since fe411a6 (large bodies checked in worker threads); assertions unchanged.
  it('G4-2, closed in fe411a6 (was FAULT (low)): eight request bodies of one creator sent at once, each 62 MiB of escaped quotes in one message (valid JSON, inside every bound), hold the gateway\'s event loop for seconds: another creator\'s stream, a ping every 20 ms, waits 2 to 4 s between two events (measured 2.4 and 4.0 s; one such body alone: about 0.9 s, a top-level object of 500,000 escaped keys about 1.3 s). Nothing bounds how many bodies are scanned and parsed at once (REQ-TECH-72 "passes a streamed reply through as it arrives")', async () => {
    const c = await startChild();
    try {
      const body = Buffer.from(`{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"${'\\"'.repeat(31 * MiB)}"}]}`);
      const victim = postRaw(c.url, c.bobToken, Buffer.from(requestBody('claude-sonnet-5-5', true)));
      await sleep(300);
      await c.mem();
      const rs = await Promise.all(Array.from({ length: 8 }, () => postRaw(c.url, c.token, body)));
      const v = await victim;
      const m = await c.mem();
      expect(rs.every((r) => r.status === 200 || r.status === 502)).toBe(true);
      expect(v.status).toBe(200);
      // a stream passed on "as it arrives": no event held back a whole second by another creator's requests
      const seen = JSON.stringify({ victimMaxGapMs: v.maxGapMs, lagMaxMs: m.lagMaxMs });
      expect(v.maxGapMs, seen).toBeLessThan(1000);
      expect(m.lagMaxMs, seen).toBeLessThan(1000);
    } finally {
      c.kill();
    }
  }, 120_000);

  // Retitled in the fix-rounds pass: passes since fe411a6 (bodies take their bytes from per-creator and total budgets
  // before they are read); assertions unchanged.
  it('G4-1, closed in fe411a6 (was FAULT (medium)): request bodies still arriving were held in memory with no bound per creator or in all: 24 connections of one creator, each sending 63 MiB of a 64 MiB body and then waiting (Node lets a request take 5 minutes), take the gateway\'s resident memory up by about 1.5 GiB; at that rate about 30 such connections exhaust a 2 GiB container and the process is killed with every other creator\'s call in flight cut and left open, paid and not deducted (REQ-PROD-58; G3-1\'s harm by another road)', async () => {
    const c = await startChild();
    try {
      const before = (await c.mem()).rssMiB;
      const body = Buffer.from(`{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"${'a'.repeat(64 * MiB - 200)}"}]}`);
      expect(body.length).toBeLessThan(64 * MiB);
      for (let i = 0; i < 24; i++) void postRaw(c.url, c.token, body, true);
      let peak = before;
      for (let s = 0; s < 12; s++) { await sleep(500); peak = Math.max(peak, (await c.mem()).rssMiB); }
      // what one creator's unfinished uploads may hold should be bounded, as what is held for its slow readers is (G3-2)
      expect(peak - before).toBeLessThan(512);
    } finally {
      c.kill();
    }
  }, 120_000);
});
