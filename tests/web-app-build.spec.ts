// The web tests' build check (tests/helpers/web-app.ts): a web test never serves a build older than the sources of web/
// and lib/. The check used to compare modification times, and was skipped altogether by `noBuild`, so web/.next built
// before a fix was served after it (the Orchestrator, 2026-12-05: web-verify7-surface failed against a stale build).
// Now a content hash of the sources is recorded in the build folder and compared. Builds into its own folder.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildIsFresh, ensureBuilt, sourcesHash, startWebApp, BUILD_STAMP, WEB } from './helpers/web-app';

const DIST = '.next-buildcheck';
const PROBE = path.join(WEB, 'server', 'zz-buildcheck-probe.ts');

afterAll(() => {
  fs.rmSync(PROBE, { force: true });
  fs.rmSync(path.join(WEB, DIST), { recursive: true, force: true });
});

describe('the web tests\' build check', () => {
  it('builds once; a source changed (even given an old modification time) is rebuilt; a file touched without change is not', () => {
    fs.rmSync(path.join(WEB, DIST), { recursive: true, force: true });
    expect(ensureBuilt(false, {}, DIST)).toBe(true);
    expect(buildIsFresh(DIST)).toBe(true);
    expect(ensureBuilt(false, {}, DIST)).toBe(false);

    // A changed source with a modification time older than the build: the old check (newer mtime only) missed it.
    const before = sourcesHash();
    fs.writeFileSync(PROBE, 'export const probe = 1;\n');
    fs.utimesSync(PROBE, new Date('2000-01-01'), new Date('2000-01-01'));
    const id = path.join(WEB, DIST, 'BUILD_ID');
    expect(fs.statSync(PROBE).mtimeMs).toBeLessThan(fs.statSync(id).mtimeMs);
    expect(sourcesHash()).not.toBe(before);
    expect(buildIsFresh(DIST)).toBe(false);
    expect(ensureBuilt(false, {}, DIST)).toBe(true);
    expect(buildIsFresh(DIST)).toBe(true);

    // Touched, not changed: no rebuild.
    fs.utimesSync(PROBE, new Date(), new Date());
    expect(ensureBuilt(false, {}, DIST)).toBe(false);

    // Removed again: a change too.
    fs.rmSync(PROBE);
    expect(ensureBuilt(false, {}, DIST)).toBe(true);
  }, 600_000);

  it('a build folder with no record of its sources (made by hand, or before this check) is built again; a build under another environment too, unless the test asks for any', () => {
    fs.rmSync(path.join(WEB, DIST, BUILD_STAMP), { force: true });
    expect(buildIsFresh(DIST)).toBe(false);
    expect(ensureBuilt(false, {}, DIST)).toBe(true);
    expect(buildIsFresh(DIST, { SOME_BUILD_SETTING: 'x' })).toBe(false);
    expect(buildIsFresh(DIST, { SOME_BUILD_SETTING: 'x' }, { anyEnv: true })).toBe(true);
  }, 600_000);

  it('startWebApp with noBuild (as the Verifier\'s files call it) still rebuilds a stale build before serving it', async () => {
    fs.writeFileSync(PROBE, 'export const probe = 2;\n');
    expect(buildIsFresh(DIST)).toBe(false);
    const idBefore = fs.readFileSync(path.join(WEB, DIST, 'BUILD_ID'), 'utf8');
    const h = await startWebApp('buildcheck', { noBuild: true, worker: 'none', dist: DIST });
    try {
      // Rebuilt before it was served: a new build, whose record names the sources with the probe in them. (Not
      // buildIsFresh now: other work may be changing lib/ meanwhile, which rightly makes it stale again.)
      expect(fs.readFileSync(path.join(WEB, DIST, 'BUILD_ID'), 'utf8')).not.toBe(idBefore);
      expect(JSON.parse(fs.readFileSync(path.join(WEB, DIST, BUILD_STAMP), 'utf8')).sources).toBeTruthy();
      expect((await fetch(`${h.url}/sign-in`)).status).toBe(200);
    } finally {
      await h.close();
      fs.rmSync(PROBE, { force: true });
    }
  }, 600_000);
});
