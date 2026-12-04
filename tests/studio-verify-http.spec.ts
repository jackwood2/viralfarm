// Verifier's attacks on tools/studio's HTTP side (server.ts): the request guard (Host, Origin, Sec-Fetch-Site, methods,
// the x-studio header), every route that serves a file, uploads, and where it listens. --dry: no provider, no key.
import fs from 'node:fs';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject } from '../lib/projects';
import { solidPng } from './helpers/projects-fakes';
import { dropDb, settle, studioDataDir, studioDbUrl, studioEnv, type Studio } from './helpers/studio-server';
import { SERVER, startStudioAt } from './helpers/studio-verify';

let s: Studio;
let pool: pg.Pool;
let dbUrl = '';
let dataDir = '';
let projectId = '';
let videoId = '';
let refId = '';
const SDK = 240_000;

beforeAll(async () => {
  dbUrl = studioDbUrl('http');
  dataDir = studioDataDir('http');
  s = await startStudioAt(SERVER, studioEnv({ dbUrl, dataDir }));
  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
  projectId = (await s.req('POST', '/api/projects', { json: { title: 'http' } })).json.projectId;
  const up = await s.req('POST', `/api/projects/${projectId}/references`, { raw: solidPng(40, 40, [200, 10, 10]) });
  expect(up.status).toBe(201);
  refId = up.json.referenceId;
  await s.req('POST', `/api/projects/${projectId}/send`, { json: { input: { kind: 'idea', text: 'Waves.', wants: 'video' } } });
  const v = await settle(s, projectId);
  expect(v.state.lastOutcome?.kind).toBe('video');
  videoId = v.state.latestVideo.fileId;
}, SDK);

afterAll(async () => {
  await s?.stop();
  await pool?.end();
  if (dbUrl) await dropDb(dbUrl);
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
}, 60_000);

/** A raw request, byte for byte (for what an HTTP client will not send: no Host, two Hosts, odd methods). */
function raw(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(s.port, '127.0.0.1', () => c.end(text));
    let out = '';
    c.on('data', (d) => (out += d.toString('latin1')));
    c.on('end', () => resolve(out));
    c.on('close', () => resolve(out));
    c.on('error', reject);
  });
}
const status = (reply: string) => Number(/^HTTP\/1\.[01] (\d{3})/.exec(reply)?.[1] ?? 0);

describe('tools/studio: the HTTP side (Verifier)', () => {
  it('the guard: rebinding-shaped and odd Host values, foreign or null Origins, cross-site fetches, other methods and header variants are refused and change nothing', async () => {
    const before = (await s.req('GET', '/api/summary')).json;
    const port = s.port;
    const hosts = [`localhost.:${port}`, `127.0.0.1.:${port}`, `[::1]:${port}`, `127.1:${port}`, `0.0.0.0:${port}`, `LOCALHOST:${port}`,
      `127.0.0.1:${port}.evil.example`, `127.0.0.1`, `localhost`, `evil.example`, `127.0.0.1:${port}@evil.example`]; // no Host at all: the raw HTTP/1.0 request below (Node's client fills an empty one in)
    const byHost: Record<string, number> = {};
    for (const host of hosts) byHost[host] = (await s.req('POST', '/api/credits', { json: { credits: 1 }, host })).status;
    expect(byHost).toEqual(Object.fromEntries(hosts.map((h) => [h, 403])));
    const origins = ['null', `http://127.0.0.1:${port}.evil.example`, `https://127.0.0.1:${port}`, `http://127.0.0.1:${port}/`, `http://localhost:${port + 1}`, 'http://evil.example', ''];
    for (const origin of origins) expect((await s.req('POST', '/api/credits', { json: { credits: 1 }, headers: { origin } })).status, origin).toBe(403);
    for (const site of ['cross-site', 'same-site', 'CROSS-SITE', '']) expect((await s.req('POST', '/api/credits', { json: { credits: 1 }, headers: { 'sec-fetch-site': site } })).status, site).toBe(403);
    for (const x of ['', 'true', '01', '2', '1,1']) expect((await s.req('POST', '/api/credits', { json: { credits: 1 }, headers: { 'x-studio': x } })).status, `x-studio ${x}`).toBe(403);
    for (const m of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE', 'PROPFIND']) expect((await s.req(m, '/api/credits', { json: { credits: 1 } })).status, m).toBe(403);
    // what no browser sends: no Host at all (HTTP/1.0); two Host headers, the foreign one first
    expect(status(await raw(`POST /api/credits HTTP/1.0\r\nx-studio: 1\r\ncontent-type: application/json\r\ncontent-length: 13\r\n\r\n{"credits":1}`))).toBe(403);
    expect([400, 403]).toContain(status(await raw(`POST /api/credits HTTP/1.1\r\nHost: evil.example:${port}\r\nHost: 127.0.0.1:${port}\r\nx-studio: 1\r\ncontent-type: application/json\r\ncontent-length: 13\r\nconnection: close\r\n\r\n{"credits":1}`)));
    // an absolute-form target naming another host is still judged by Host, and serves only the local path
    expect(status(await raw(`GET http://evil.example/api/summary HTTP/1.1\r\nHost: evil.example\r\nconnection: close\r\n\r\n`))).toBe(403);
    // a JSON body sent as a form (what a cross-site form could post) is refused even with the header
    expect((await s.req('POST', '/api/credits', { raw: Buffer.from('{"credits":1}'), headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    const after = (await s.req('GET', '/api/summary')).json;
    expect(after.balanceMicroCredits).toBe(before.balanceMicroCredits);
    expect(after.projects.length).toBe(before.projects.length);
  });

  it('every file route: traversal, encoded and mixed-case ids, another kind, another project and another creator\'s project serve nothing', async () => {
    const other = await s.req('POST', '/api/projects', { json: { title: 'other' } });
    const otherId = other.json.projectId;
    // a second creator in the same database, with a project of its own
    const c2 = (await pool.query(`insert into public.creators (user_id, has_active_plan) values (gen_random_uuid(), true) returning id`)).rows[0].id;
    const foreign = (await createProject(pool, { creatorId: c2, title: 'theirs' })).projectId;
    const paths = [
      '/../package.json', '/%2e%2e/package.json', '/app.js/../../package.json', '//etc/passwd', '/public/app.js', '/tools/studio/server.ts',
      '/index.html', '/app.js%00',
      `/api/projects/${projectId}/video/../../../../package.json`, `/api/projects/${projectId}/video/%2e%2e%2f%2e%2e%2fpackage.json`,
      `/api/projects/${projectId}/references/${videoId}`, `/api/projects/${projectId}/video/${refId}`,
      `/api/projects/${otherId}/video/${videoId}`, `/api/projects/${otherId}/references/${refId}`,
      `/api/projects/${projectId}/video/${videoId.toUpperCase()}`, `/api/projects/${projectId.toUpperCase()}/video/${videoId}`,
      `/api/projects/${'-'.repeat(36)}`, `/api/projects/${foreign}`, `/api/projects/${foreign}/video/${videoId}`,
      `/api/projects/${projectId}/video/${videoId}/`, `/api/projects/${projectId}/video/${videoId}x`,
    ];
    for (const p of paths) {
      const r = await s.req('GET', p);
      expect([400, 403, 404], `${p} -> ${r.status}`).toContain(r.status);
      const text = r.body.toString('latin1');
      expect(text).not.toMatch(/"name": "viralfarm"|root:x:0|createServer|ftyp/);
    }
    // a foreign creator's project cannot be sent to or uploaded into either
    expect((await s.req('POST', `/api/projects/${foreign}/send`, { json: { input: { kind: 'idea', text: 'x', wants: 'video' } } })).status).toBe(404);
    expect((await s.req('POST', `/api/projects/${foreign}/references`, { raw: solidPng(4, 4, [1, 2, 3]) })).status).toBe(404);
    // the real ones still work
    expect((await s.req('GET', `/api/projects/${projectId}/video/${videoId}`)).status).toBe(200);
    expect((await s.req('GET', `/api/projects/${projectId}/references/${refId}`)).status).toBe(200);
  });

  it('ranges at the edges answer 206 or 416 and never more than the file', async () => {
    const whole = await s.req('GET', `/api/projects/${projectId}/video/${videoId}`);
    const size = whole.body.length;
    const cases: [string, number][] = [
      ['bytes=0-0', 206], [`bytes=${size - 1}-`, 206], [`bytes=0-${size * 10}`, 206], ['bytes=-1', 206], [`bytes=-${size * 2}`, 206],
      [`bytes=${size}-`, 416], ['bytes=-0', 416], ['bytes=5-1', 416], ['bytes=0-1,3-4', 416], ['bytes=99999999999999999999-', 416], ['bytes=--1', 416], ['items=0-1', 416],
    ];
    for (const [range, want] of cases) {
      const r = await s.req('GET', `/api/projects/${projectId}/video/${videoId}`, { headers: { range } });
      expect(r.status, range).toBe(want);
      expect(r.body.length).toBeLessThanOrEqual(size);
    }
  });

  it('uploads: over the limit by a declared length or chunked, a non-picture, past the count when raced; a JSON body over 64 KiB', async () => {
    const big = Buffer.alloc(20_001, 1); // STUDIO_UPLOAD_MAX_BYTES = 20000
    expect((await s.req('POST', `/api/projects/${projectId}/references`, { raw: big })).status).toBe(413);
    // chunked, no declared length
    const chunked = await raw(`POST /api/projects/${projectId}/references HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nx-studio: 1\r\ncontent-type: image/png\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n${(30000).toString(16)}\r\n${'A'.repeat(30000)}\r\n0\r\n\r\n`);
    expect(status(chunked)).toBe(413);
    expect((await s.req('POST', `/api/projects/${projectId}/references`, { raw: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') })).status).toBe(400);
    expect((await s.req('POST', `/api/projects/${projectId}/references`, { raw: Buffer.alloc(0) })).status).toBe(400);
    // REFERENCE_MAX_COUNT = 3; one is already there: ten more at once
    const p2 = (await s.req('POST', '/api/projects', { json: { title: 'refs' } })).json.projectId;
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => s.req('POST', `/api/projects/${p2}/references`, { raw: solidPng(30 + i, 30, [i, 2, 3]) })));
    expect(rs.filter((r) => r.status === 201).length).toBe(3);
    const n = (await pool.query(`select count(*)::int as n from project_files where project_id = $1 and kind = 'reference' and deleted_at is null`, [p2])).rows[0].n;
    expect(n).toBe(3);
    const json = Buffer.from(JSON.stringify({ title: 'x'.repeat(70 * 1024) }));
    expect((await s.req('POST', '/api/projects', { raw: json, headers: { 'content-type': 'application/json' } })).status).toBe(413);
  });

  it('listens on 127.0.0.1 only: the page, the gateway and the stand-in model of every process the studio started', () => {
    const tree = new Set<number>([s.child.pid!]);
    const ps = execFileSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of ps) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
    const ss = execFileSync('ss', ['-Hltnp'], { encoding: 'utf8' });
    const mine = ss.split('\n').filter((l) => [...l.matchAll(/pid=(\d+)/g)].some((m) => tree.has(Number(m[1]))));
    expect(mine.length).toBeGreaterThanOrEqual(2); // the page and the gateway at least
    for (const l of mine) expect(l.split(/\s+/)[3], l).toMatch(/^127\.0\.0\.1:\d+$/);
  });
});
