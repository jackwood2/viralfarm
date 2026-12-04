// Verifier (docs/verification/engine-2026-12-04.md): engine/README.md says shots are [[start time, name], ...].
// The driver checks only that the first start is 0, so shots written as [start, end] pairs (what an agent
// working from engine/GUIDE.md alone wrote, since the guide never gives the shape) are accepted and the
// numbers become shot names. EXPECTED TO FAIL until build()'s result is validated.
import { describe, it, expect } from 'vitest';
import { openPage } from '../engine/tools/page.mjs';

describe('the engine refuses a film whose shots are not [start, name] pairs', () => {
  it('shots given as [start, end] numbers fail to open', async () => {
    let p: any;
    const result = await openPage({ film: '/tests/fixtures/engine-verify/film.js?mode=numeric-shots' })
      .then(async (x) => { p = x; const s = await x.page.evaluate(() => (window as any).renderAt({ t: 0.2 }).shot); return `opened, shot name ${JSON.stringify(s)}`; }, () => 'refused');
    await p?.close();
    expect(result).toBe('refused');
  });
});
