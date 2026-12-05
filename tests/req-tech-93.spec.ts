// REQ-TECH-93: no single failure takes the rest down, and everything recovers by itself.
//
// Runs the chaos suite (tests/chaos/): the real programs as separate processes (the built web app, two workers with the
// billing proxy inside them, the scheduler) on a database of their own behind a TCP proxy, with stand-ins for every
// provider; each scenario makes a failure happen at a seeded moment while several creators' projects are under way,
// takes it away, and runs the same six checks (money, work, leftovers, isolation, the team told, new work afterwards).
//
//   npx vitest run tests/req-tech-93.spec.ts                       the quick set (a few minutes)
//   CHAOS_FULL=1 npx vitest run tests/req-tech-93.spec.ts          every scenario, alone and in pairs, several seeds each
//   CHAOS_SCENARIO=worker-kill-one CHAOS_SEED=7 npx vitest run tests/req-tech-93.spec.ts   replay one run
//
// A scenario whose checks fail is a FINDING: its test is titled "FAULT (<severity>) ..." (tests/chaos/findings.ts) and
// left failing until the product is fixed. Nothing here fixes product code. See tests/chaos/README.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ALL } from './chaos/scenarios';
import { calibrate, describe as describeRun, runScenario, type RunResult } from './chaos/lib/runner';
import { FINDINGS } from './chaos/findings';
import { runContainersAll, suiteProcessesAll } from './chaos/lib/leftovers';

const FULL = process.env.CHAOS_FULL === '1';
const ONLY = process.env.CHAOS_SCENARIO?.split(',').map((s) => s.trim()).filter(Boolean);
const SEED = process.env.CHAOS_SEED ? Number(process.env.CHAOS_SEED) : null;
const BASE = Number(process.env.CHAOS_SEED_BASE ?? 1);

const chosen = ALL.filter((s) => (ONLY ? ONLY.includes(s.id) : FULL || s.quick));
const seedsFor = (runs: number) => (SEED !== null ? [SEED] : Array.from({ length: FULL ? runs : 1 }, (_, i) => BASE + i));

let normalMs = 60_000;
const results: RunResult[] = [];

describe('REQ-TECH-93: no single failure takes the rest down, and everything recovers by itself', () => {
  beforeAll(async () => {
    // The calm run: the same work with no failure. Normal is three times its slowest project, plus a lease (8 s) and a
    // supervisor restart (2 s) and slack: a failure elsewhere may cost capacity, not more.
    const calm = await calibrate();
    normalMs = Math.round(3 * calm.maxMs + 20_000);
    console.log(`calm run: projects took ${calm.times.map((t) => (t / 1000).toFixed(1)).join(', ')} s; normal is at most ${(normalMs / 1000).toFixed(1)} s`);
  }, 300_000);

  afterAll(() => {
    console.log(`\n==== chaos suite: ${results.filter((r) => r.ok).length} of ${results.length} runs passed ====`);
    for (const r of results) console.log(describeRun(r));
  });

  for (const sc of chosen) {
    for (const seed of seedsFor(sc.runs ?? 3)) {
      const f = FINDINGS[sc.id];
      const title = `${f ? `FAULT (${f.severity}) ${f.title}: ` : ''}${sc.id}: ${sc.title} [seed ${seed}]`;
      it(title, async () => {
        console.log(`\n>>> ${sc.id} seed=${seed} (replay: CHAOS_SCENARIO=${sc.id} CHAOS_SEED=${seed})\n    should: ${sc.should}`);
        const r = await runScenario(sc, seed, normalMs);
        results.push(r);
        const text = describeRun(r);
        console.log(text);
        expect(r.afterClose, 'the suite left something of its own running').toEqual([]);
        expect(r.ok, text).toBe(true);
      }, 900_000);
    }
  }

  it('nothing the suite started is left running (processes, containers)', async () => {
    expect(suiteProcessesAll()).toEqual([]);
    expect(await runContainersAll()).toEqual([]);
  }, 60_000);
});
