// REQ-PROD-70: the agent is told when credits are low.
//
// RTM: "every tool reply carries the balance and the step's cost; below LOW_CREDITS_THRESHOLD it also carries the
// stop-quickly notice and above it does not; a balance raised mid-work removes the notice from the next reply".
//
// Run against the REAL Agent SDK through the REAL lib/gateway, with a scripted stand-in model (no cost). What the model
// saw is read from the requests the stand-in received (the tool results in each request), so the notice is proven to
// reach the model, not only to be written. The instructions' part (how to stop well) is lib/runner/instructions.md,
// checked by the last test for the words the notice relies on.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { LOW_CREDITS_NOTICE } from '../lib/runner';
import { startHarness, turn, CREATOR, type Harness } from './helpers/runner-harness';
import { lastToolResults } from './helpers/runner-upstream';

let h: Harness;
beforeAll(async () => { h = await startHarness({ balance: 12_000_000 }); });   // 12 credits; LOW_CREDITS_THRESHOLD 10
afterAll(async () => { await h?.close(); });

const FOOTER = /This step cost (\d+\.\d\d) credits\. Balance: (-?\d+) credits\./;

describe('REQ-PROD-70 every tool reply carries the balance and the step cost, and the low-credits notice below the threshold', () => {
  it('above, below, and raised again: the notice follows the balance at each reply', async () => {
    const seen: { balance: number; notice: boolean }[] = [];
    // a voice from an earlier turn, restored by the control plane, so the draft can render before make_voice
    fs.mkdirSync(path.join(h.workspace, 'voice'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'voice/narration.wav'), 'RIFF earlier take');
    fs.writeFileSync(path.join(h.workspace, 'voice/narration.words.json'), '[{"w":"A","s":0,"e":0.2}]');
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: 'export async function build(E) {}' } }] },
      // 12 credits less two model calls: above the threshold.
      (req) => {
        const [r] = lastToolResults(req);
        seen.push({ balance: h.charger.balance(CREATOR), notice: r.text.includes(LOW_CREDITS_NOTICE) });
        expect(r.text).toMatch(FOOTER);
        expect(r.text.match(FOOTER)![1]).toBe('0.00');
        expect(r.text).not.toContain('LOW CREDITS');
        h.renderer.plans.push({ outcome: 'video', costMicroCredits: 3_000_000 });
        return { tools: [{ name: 'render_draft', input: { beats: [{ shot: 'hook', word: 0 }] } }, { name: 'read_file', input: { path: 'missing.js' } }] };
      },
      // The draft cost 3 credits: below 10. Both replies, the refusal included, carry the notice.
      (req) => {
        const rs = lastToolResults(req);
        expect(rs).toHaveLength(2);
        expect(rs[0].text.match(FOOTER)![1]).toBe('3.00');
        for (const r of rs) {
          expect(r.text).toMatch(FOOTER);
          expect(r.text).toContain(LOW_CREDITS_NOTICE);
        }
        expect(rs[1].isError).toBe(true);
        seen.push({ balance: h.charger.balance(CREATOR), notice: true });
        h.setBalance(50_000_000);   // the creator buys credits mid-work
        return { tools: [{ name: 'make_voice', input: { text: 'A cat jumps over the moon.' } }] };
      },
      // Raised: the next reply has no notice.
      (req) => {
        const [r] = lastToolResults(req);
        expect(r.text).toMatch(FOOTER);
        expect(r.text.match(FOOTER)![1]).toBe('0.50');
        expect(r.text).not.toContain('LOW CREDITS');
        seen.push({ balance: h.charger.balance(CREATOR), notice: false });
        return { tools: [{ name: 'ask_creator', input: { question: 'Should the cat be orange?' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'A cat jumps over the moon.', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'Should the cat be orange?' });
    expect(h.model.remaining()).toBe(0);
    expect(seen.map((s) => s.notice)).toEqual([false, true, false]);
    // Every tool reply the SDK reported (the turn-ending one included) carries the footer; the balance shown is the
    // balance at that moment, rounded down to whole credits.
    const results = h.toolResults();
    expect(results.map((x) => x.name)).toEqual(['write_file', 'render_draft', 'read_file', 'make_voice', 'ask_creator']);
    for (const x of results) expect(x.text).toMatch(FOOTER);
    const shown = results.map((x) => Number(x.text.match(FOOTER)![2]));
    expect(shown[0]).toBe(11);              // 12 credits less two model calls of a few hundred millionths
    expect(shown[1]).toBe(8);               // less the 3-credit draft
    expect(shown[3]).toBe(49);              // 50 bought, less the 0.5-credit voice and a model call
    expect(results.filter((x) => x.text.includes(LOW_CREDITS_NOTICE)).map((x) => x.name)).toEqual(['render_draft', 'read_file']);
  });

  it('the first message of a turn carries the balance, with the notice when it is already low', async () => {
    h.setBalance(4_000_000);
    h.model.push((req) => {
      const first = req.body.messages.filter((m) => m.role === 'user').at(-1)!;
      const text = JSON.stringify(first.content);
      expect(text).toContain('Balance: 4 credits.');
      expect(text).toContain('LOW CREDITS');
      return { tools: [{ name: 'show_plan', input: { title: 'Plan', markdown: '- hook' } }] };
    });
    const r = await turn(h, { kind: 'idea', text: 'A dog surfs.', wants: 'intermediate' }, { workspace: h.newWorkspace() });
    expect(r.outcome).toEqual({ kind: 'intermediate', title: 'Plan', markdown: '- hook' });
  });

  it("the instructions say how to stop well when the notice appears: save, start nothing new, show what it has", () => {
    const text = fs.readFileSync(path.join(__dirname, '../lib/runner/instructions.md'), 'utf8');
    expect(text).toContain('When a reply says LOW CREDITS: stop quickly.');
    expect(text).toMatch(/write_file, start nothing new/);
    expect(text).toMatch(/end the turn now: deliver_video .*show_plan .*ask_creator/s);
  });
});
