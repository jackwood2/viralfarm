// Verifier (docs/verification/engine-2026-12-04.md), REQ-TECH-38: "While rendering, the film's page can load
// files only from the job's own folder and the engine; a request to any other address fails the render."
// engine/tools/page.mjs (openPage, exported for worker/) serves the whole repository root and lets any
// request that succeeds through, so a film can read repository files and reach other addresses.
// EXPECTED TO FAIL until the fence exists (here or in worker/).
import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openPage } from '../engine/tools/page.mjs';

const FILM = '/tests/fixtures/engine-verify/film.js';

describe('REQ-TECH-38: the film page cannot reach outside the job folder and the engine', () => {
  let other: http.Server;
  let port = 0;
  beforeAll(async () => {
    other = http.createServer((_q, r) => { r.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); r.end('reached'); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    port = (other.address() as any).port;
  });
  afterAll(() => new Promise<void>((r) => other.close(() => r())));

  it('control: the fixture film opens when it asks for nothing outside', async () => {
    const p = await openPage({ film: FILM });
    await p.close();
  });

  it('a film that reads a repository file outside the engine and its own folder fails to open', async () => {
    let p: any;
    const opened = openPage({ film: `${FILM}?mode=fetch-repo` }).then((x) => { p = x; return 'opened'; }, () => 'refused');
    const result = await opened;
    await p?.close();
    expect(result).toBe('refused');
  });

  it('a film that requests another address fails to open', async () => {
    let p: any;
    const result = await openPage({ film: `${FILM}?mode=fetch-other&port=${port}` }).then((x) => { p = x; return 'opened'; }, () => 'refused');
    await p?.close();
    expect(result).toBe('refused');
  });
});
