// REQ-TECH-38: while rendering, the film's page can load files only from the job's own folder and the
// engine; a request to any other address fails the render.
// RTM: a film that fetches an outside address fails the render and names the address.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { render } from '../worker/index.mjs';
import { SAMPLE, fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech38');
afterAll(() => tmp.remove());

describe('REQ-TECH-38 no requests outside the job folder and the engine', () => {
  it('a film that fetches an outside address fails and names the address, even though it caught the error', async () => {
    const out = tmp.file('o.mp4');
    const err = await render({ film: fixtureFilm('fetches-outside'), first: 0, count: 2, scale: 0.25, out }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('outside-request');
    expect(err.message).toContain('https://example.com/viralfarm-fixture.json');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('a film that asks the local server for a file outside its folder and the engine fails too', async () => {
    const err = await render({ film: fixtureFilm('reads-outside-folder'), first: 0, count: 2, scale: 0.25, out: tmp.file('l.mp4') }).catch((e: any) => e);
    expect(err.code).toBe('outside-request');
    expect(err.message).toMatch(/\/package\.json/);
  });

  it('the sample film, which loads only the engine, three.js and its own folder, renders and records what it loaded', async () => {
    const rec = await render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('s.mp4') });
    expect(rec.blocked).toEqual([]);
    expect(rec.loaded.length).toBeGreaterThan(5);
    for (const p of rec.loaded) expect(p).toMatch(/^\/(engine\/|node_modules\/three\/)/);
  });
});
