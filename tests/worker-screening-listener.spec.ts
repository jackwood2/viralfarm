// The worker's screening service may face the internet (the web app on Vercel calls it through a public address, behind
// TLS): tools/worker/run-worker.ts. What is proved here:
//   - SCREENING_HOST chooses the screening listener's address (default 127.0.0.1; 0.0.0.0 or :: allowed; anything else
//     refused at start); the billing proxy (the gateway) stays on 127.0.0.1 whatever it says, and is not reachable on a
//     non-loopback address of the machine;
//   - only POST /screen and GET /health exist (404 otherwise); the bearer check comes first, in constant time, and a
//     missing or wrong one is answered 401 without the body being read; a body past SCREENING_MAX_BODY_BYTES is refused
//     413 (by its declared length before reading, or as soon as it passes the bound); requests per minute are bounded per
//     source and in all (429); GET /health says only ok or not ok; headers and the whole request have time limits; no
//     request content reaches the log.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { readScreeningListener, screeningServer, type WorkerHealth } from '../tools/worker/run-worker';
import { ROOT, SETTINGS } from './helpers/web-app';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { SERVICE_ROLE } from '../lib/db';

const SECRET = 'a'.repeat(40);
let tmp = '';
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-screenl-')); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

interface Reply { status: number; body: string; headers: http.IncomingHttpHeaders }
function request(port: number, o: { method?: string; path?: string; auth?: string | null; body?: Buffer | string; headers?: Record<string, string>; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.auth !== null) headers.authorization = o.auth ?? `Bearer ${SECRET}`;
    const req = http.request({ host: o.host ?? '127.0.0.1', port, method: o.method ?? 'POST', path: o.path ?? '/screen', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

async function start(o: { health?: WorkerHealth; env?: Record<string, string>; screen?: () => Promise<unknown>; seen?: { bodyRead: number } } = {}) {
  const limits = readScreeningListener({ ...o.env });
  const lines: string[] = [];
  const seen = o.seen ?? { bodyRead: 0 };
  const screener = { screen: async (r: { texts: string[] }) => { seen.bodyRead++; return (o.screen ? o.screen() : { allowed: true, reason: `saw ${r.texts.length}` }) as never; } };
  const server = screeningServer(screener, SECRET, tmp, o.health ?? { state: 'ready' }, { limits, log: (e) => lines.push(JSON.stringify(e)) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { server, port: (server.address() as AddressInfo).port, lines, seen, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
const body = (texts: string[] = ['hello']) => JSON.stringify({ projectId: 'p', creatorId: 'c', inputId: 'i', texts, images: [] });

describe('the screening listener, as it would face the internet', () => {
  it('only POST /screen and GET /health exist; a wrong or missing bearer is 401 with the body never read; a right one screens', async () => {
    const s = await start();
    try {
      expect((await request(s.port, { method: 'GET', path: '/' , auth: null })).status).toBe(404);
      expect((await request(s.port, { method: 'POST', path: '/v1/messages' })).status).toBe(404);
      expect((await request(s.port, { method: 'GET', path: '/screen' })).status).toBe(404);
      expect((await request(s.port, { method: 'PUT', path: '/health', auth: null })).status).toBe(404);
      for (const auth of [null, '', 'Bearer x', `Bearer ${SECRET}x`, `bearer ${SECRET}`, `Bearer ${'b'.repeat(40)}`]) {
        const r = await request(s.port, { auth, body: body() });
        expect({ auth, status: r.status }).toEqual({ auth, status: 401 });
      }
      expect(s.seen.bodyRead).toBe(0);
      const ok = await request(s.port, { body: body(['a', 'b']) });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ allowed: true, reason: 'saw 2' });
    } finally { await s.close(); }
  });

  it('401 comes before any byte of the body is taken: a client that declares a large body and sends none is answered at once', async () => {
    const s = await start();
    try {
      const t0 = Date.now();
      const r = await new Promise<string>((resolve) => {
        const sock = net.connect(s.port, '127.0.0.1', () => sock.write(`POST /screen HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer nope\r\nContent-Length: 50000000\r\n\r\n`));
        let out = '';
        sock.on('data', (d) => { out += d; if (out.includes('\r\n\r\n')) { sock.destroy(); resolve(out); } });
      });
      expect(r.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally { await s.close(); }
  });

  it('a body past SCREENING_MAX_BODY_BYTES is refused 413: by its declared length before reading, or once a chunked one passes it', async () => {
    const s = await start({ env: { SCREENING_MAX_BODY_BYTES: '2000' } });
    try {
      expect((await request(s.port, { body: 'x'.repeat(2001) })).status).toBe(413);
      const chunked = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/screen', headers: { authorization: `Bearer ${SECRET}`, 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', (e) => (String(e).includes('EPIPE') || String(e).includes('ECONNRESET') ? resolve(413) : reject(e)));
        for (let i = 0; i < 10; i++) req.write('y'.repeat(500));
        req.end();
      });
      expect(chunked).toBe(413);
      expect(s.seen.bodyRead).toBe(0);
      expect((await request(s.port, { body: body() })).status).toBe(200);
    } finally { await s.close(); }
  });

  it('requests per minute are bounded per source and in all (429); /health counts too', async () => {
    const s = await start({ env: { SCREENING_RATE_PER_SOURCE_PER_MINUTE: '3', SCREENING_RATE_PER_MINUTE: '1000' } });
    try {
      const st = [];
      for (let i = 0; i < 5; i++) st.push((await request(s.port, { body: body() })).status);
      expect(st).toEqual([200, 200, 200, 429, 429]);
      expect((await request(s.port, { method: 'GET', path: '/health', auth: null })).status).toBe(429);
    } finally { await s.close(); }
    const g = await start({ env: { SCREENING_RATE_PER_SOURCE_PER_MINUTE: '1000', SCREENING_RATE_PER_MINUTE: '2' } });
    try {
      const st = [];
      for (let i = 0; i < 3; i++) st.push((await request(g.port, { body: body() })).status);
      expect(st).toEqual([200, 200, 429]);
    } finally { await g.close(); }
  });

  it('GET /health says only ok or not ok; not ready, /screen is 503 so the web app tries another worker', async () => {
    const health: WorkerHealth = { state: 'waiting_for_database' };
    const s = await start({ health });
    try {
      const down = await request(s.port, { method: 'GET', path: '/health', auth: null });
      expect({ status: down.status, body: JSON.parse(down.body) }).toEqual({ status: 503, body: { ok: false } });
      expect((await request(s.port, { body: body() })).status).toBe(503);
      health.state = 'ready';
      const up = await request(s.port, { method: 'GET', path: '/health', auth: null });
      expect({ status: up.status, body: JSON.parse(up.body) }).toEqual({ status: 200, body: { ok: true } });
    } finally { await s.close(); }
  });

  it('nothing of a request reaches the log: not its texts, not a bad body, not the screener\'s error text', async () => {
    const SECRET_TEXT = 'my-private-idea-7f3a';
    const s = await start({ screen: async () => { throw new Error(`model said ${SECRET_TEXT}`); } });
    try {
      expect((await request(s.port, { body: body([SECRET_TEXT]) })).status).toBe(200);
      expect((await request(s.port, { body: `{"texts":["${SECRET_TEXT}"` })).status).toBe(200);
      expect(s.lines.length).toBeGreaterThan(0);
      expect(s.lines.join('\n')).not.toContain(SECRET_TEXT);
      expect(s.lines.join('\n')).not.toContain(SECRET);
    } finally { await s.close(); }
  });

  it('headers and the whole request are time-limited; a client that never finishes its headers is cut', async () => {
    const s = await start({ env: { SCREENING_HEADERS_TIMEOUT_MS: '1000', SCREENING_REQUEST_TIMEOUT_MS: '1500' } });
    try {
      expect(s.server.headersTimeout).toBe(1000);
      expect(s.server.requestTimeout).toBe(1500);
      const t0 = Date.now();
      await new Promise<void>((resolve) => {
        let got = '';
        const sock = net.connect(s.port, '127.0.0.1', () => sock.write('POST /screen HTTP/1.1\r\nHost: x\r\n'));
        sock.on('data', (d) => { got += d; });
        sock.on('close', () => { expect(got.split('\r\n')[0]).toBe('HTTP/1.1 408 Request Timeout'); resolve(); });
        sock.on('error', () => {});
      });
      expect(Date.now() - t0).toBeLessThan(8000);
    } finally { await s.close(); }
  });

  it('the settings: SCREENING_HOST 127.0.0.1 by default, 0.0.0.0, :: or ::1 allowed, anything else refused; the bounds are whole numbers', () => {
    expect(readScreeningListener({}).host).toBe('127.0.0.1');
    for (const h of ['0.0.0.0', '::', '::1', '127.0.0.1']) expect(readScreeningListener({ SCREENING_HOST: h }).host).toBe(h);
    for (const h of ['10.0.0.5', 'example.com', 'localhost ']) expect(() => readScreeningListener({ SCREENING_HOST: h })).toThrow(/SCREENING_HOST/);
    expect(() => readScreeningListener({ SCREENING_MAX_BODY_BYTES: '0' })).toThrow(/SCREENING_MAX_BODY_BYTES/);
    expect(() => readScreeningListener({ SCREENING_RATE_PER_MINUTE: 'x' })).toThrow(/SCREENING_RATE_PER_MINUTE/);
    const d = readScreeningListener({});
    expect(d.maxBodyBytes).toBe(64 * 1024 * 1024);
  });
});

describe('the real worker with SCREENING_HOST=0.0.0.0: only the screening port faces outward; the billing proxy stays on loopback', () => {
  let child: ChildProcess | null = null;
  let t: LedgerTestDb;
  let login = '';
  let loginUrl = '';
  beforeAll(async () => {
    t = await createLedgerTestDb('screenlisten', { poolSize: 4 });
    login = `vf_scrl_${randomBytes(4).toString('hex')}`;
    const pw = randomBytes(12).toString('hex');
    await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
    await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
    await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
    const u = new URL(t.url);
    u.username = login;
    u.password = pw;
    loginUrl = u.toString();
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    await t?.drop();
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try { await admin.query(`drop role if exists ${login}`); } finally { await admin.end(); }
  });

  it('the screening listener is bound on every address and answers on a non-loopback one; every other listener of the worker (the billing proxy) is on 127.0.0.1 and refused on a non-loopback address', async () => {
    const port = await new Promise<number>((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
    const log: string[] = [];
    child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), '--dry'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '', HOME: tmp, LANG: 'C.UTF-8', ...SETTINGS,
        DATABASE_URL: loginUrl, WORKER_DATA_DIR: path.join(tmp, 'w'), PROJECT_STORE_DIR: path.join(tmp, 'store'),
        SCREENING_SECRET: SECRET, SCREENING_PORT: String(port), SCREENING_HOST: '0.0.0.0',
      },
    });
    child.stdout?.on('data', (d) => log.push(String(d)));
    child.stderr?.on('data', (d) => log.push(String(d)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the worker did not start: ${log.join('').slice(-1500)}`)), 90_000);
      child!.stdout?.on('data', () => { if (/WORKER READY/.test(log.join(''))) { clearTimeout(timer); resolve(); } });
      child!.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the worker exited ${code}: ${log.join('').slice(-1500)}`)); });
    });
    const mine = execFileSync('ss', ['-ltnpH']).toString().split('\n')
      .filter((l) => l.includes(`pid=${child!.pid},`))
      .map((l) => { const local = l.trim().split(/\s+/)[3]; const i = local.lastIndexOf(':'); return { addr: local.slice(0, i), port: Number(local.slice(i + 1)) }; });
    expect(mine.find((x) => x.port === port)?.addr).toMatch(/^(0\.0\.0\.0|\*)$/);
    const others = mine.filter((m) => m.port !== port);
    expect(others.length).toBeGreaterThanOrEqual(1); // the billing proxy, at least
    for (const x of others) expect(x.addr).toBe('127.0.0.1');
    // On an address of this machine that is not loopback: the screening port answers, the proxy's port is refused.
    const outward = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (outward) {
      expect((await request(port, { host: outward, method: 'GET', path: '/health', auth: null })).status).toBe(200);
      for (const x of others) {
        const err = await new Promise<string>((resolve) => { const sk = net.connect(x.port, outward); sk.on('connect', () => { sk.destroy(); resolve('connected'); }); sk.on('error', (e) => resolve((e as NodeJS.ErrnoException).code ?? 'error')); });
        expect({ port: x.port, err }).toEqual({ port: x.port, err: 'ECONNREFUSED' });
      }
    } else {
      console.log('no non-loopback IPv4 address on this machine: the bind addresses above are the proof');
    }
    child.kill('SIGTERM');
    await new Promise<void>((r) => { if (child!.exitCode !== null || child!.signalCode !== null) r(); else child!.once('exit', () => r()); });
  }, 180_000);
});
