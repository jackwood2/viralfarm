// Verifier, day-2 pass (2026-12-05, docs/verification/day2-2026-12-05.md, slice A): whether the REAL Agent SDK runs two
// of our tools at the same time when the model asks for both in one reply. It decides whether P5-2's remaining case (a
// film changed while render_final runs, so the kept final is recorded under the changed film) can happen at all.
// The real SDK through the real lib/gateway to the scripted stand-in model; the stand-in renderer made slow. No
// provider, no cost, no Docker.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startHarness, turn, type Harness } from './helpers/runner-harness';

describe('runner-verify6: our tools asked for in one reply', () => {
  let h: Harness;
  beforeEach(async () => { h = await startHarness(); });
  afterEach(async () => { await h?.close(); });

  it('render_final and write_file in one model reply run one after the other, never together: the film the render started from is the film when it reports (so P5-2\'s remaining case, a film changed during the render, is not reached through the SDK as configured)', async () => {
    const ws = h.newWorkspace();
    const film = path.join(ws, 'film', 'film.js');
    const seen: { atStart: string; atEnd: string; startedAt: number; endedAt: number }[] = [];
    const real = h.renderer.render.bind(h.renderer);
    h.renderer.render = async (r) => {
      const atStart = fs.readFileSync(film, 'utf8');
      const startedAt = Date.now();
      await new Promise((res) => setTimeout(res, 1_500));
      const out = await real(r);
      seen.push({ atStart, atEnd: fs.readFileSync(film, 'utf8'), startedAt, endedAt: Date.now() });
      return out;
    };
    let writeAt = 0;
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: '// v1' } }] },
      { tools: [{ name: 'make_voice', input: { text: 'one two three' } }] },
      { tools: [
        { name: 'render_final', input: { beats: [{ shot: 'a', word: 0 }] } },
        { name: 'write_file', input: { path: 'film/film.js', content: '// v2 written in the same reply' } },
      ] },
      (req) => { writeAt = Date.now(); void req; return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] }; },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' }, { workspace: ws });
    expect(r.outcome.kind).toBe('question');
    const results = h.toolResults().map((x) => `${x.name}:${x.isError ? 'error' : 'ok'}`);
    console.log('tool results:', JSON.stringify(results), 'render:', JSON.stringify(seen));
    expect(seen).toHaveLength(1);
    expect(fs.readFileSync(film, 'utf8')).toBe('// v2 written in the same reply');
    expect(seen[0].atStart).toBe('// v1');
    expect(seen[0].atEnd, 'write_file ran while render_final was running').toBe('// v1');
    expect(writeAt).toBeGreaterThan(seen[0].endedAt);
  }, 240_000);
});
