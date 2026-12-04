// lib/runner: one turn of a video project on the REAL Agent SDK (it spawns the `claude` CLI) through the REAL
// lib/gateway, which forwards to a scripted stand-in Messages API (tests/helpers/runner-upstream.ts). No cost. Each
// test starts at least one CLI process of about 1 GiB; they run one at a time.
//
// Proven here: our tools are called and do what they say; a turn ends with each outcome (question, intermediate,
// video, out_of_credits, failed); the turn-ending tool stops the run with no further model request; an agent that
// stops without an ending is prompted once; a resume continues the conversation from the SessionRecordStore on a fresh
// config folder and a moved workspace; a 402 mid-turn is out_of_credits and a resume completes; a tool refused for
// credits followed by a stop is out_of_credits; paths outside the workspace (links included) are refused; abort works;
// nothing leaves the SDK's processes except to the gateway; frame marks and references reach the model.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CHOOSE_PROMPT, TINY_PNG, TOOL_NAMES } from '../lib/runner';
import { send, ANTHROPIC_HEADERS, requestBody } from './helpers/gateway';
import { startHarness, turn, CREATOR, MODEL, type Harness } from './helpers/runner-harness';
import { allText, lastToolResults, lastUserImages, MCP_PREFIX, type ModelRequest } from './helpers/runner-upstream';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h?.close(); });

const lastUserText = (req: ModelRequest) => {
  const m = req.body.messages.filter((x) => x.role === 'user').at(-1)!;
  return (Array.isArray(m.content) ? (m.content as { type: string; text?: string }[]) : [{ type: 'text', text: String(m.content) }]).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
};
const scratchLeft = () => fs.readdirSync(path.join(h.root, 'scratch'));

describe('lib/runner: a turn on the real Agent SDK through the real gateway', () => {
  it('an idea ending in a question: our tools only, the file written and saved, no model request after ask_creator', async () => {
    h.model.push(
      (req) => {
        expect(lastUserText(req)).toContain("The creator's idea:\n/compact a cat on the moon");   // sent as words, not a command
        expect(req.body.tools!.map((t) => t.name).sort()).toEqual(TOOL_NAMES.map((n) => MCP_PREFIX + n).sort());
        expect(JSON.stringify(req.body.system)).toContain("You are ViralFarm's video maker.");
        expect(JSON.stringify(req.body.system)).toContain('# Writing a short against this engine');
        expect(req.body.model).toBe(MODEL);
        return { tools: [{ name: 'write_file', input: { path: 'film.js', content: '// v1' } }, { name: 'list_files', input: {} }] };
      },
      (req) => {
        const rs = lastToolResults(req);
        expect(rs[0].text).toContain('Wrote film.js (5 bytes).');
        expect(rs[1].text).toContain('film.js 5 B');
        return { text: 'One question first.', tools: [{ name: 'ask_creator', input: { question: 'How long should it be?' } }] };
      },
      { text: 'NEVER SENT' },
    );
    const r = await turn(h, { kind: 'idea', text: '/compact a cat on the moon' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'How long should it be?' });
    expect(h.model.requests).toHaveLength(2);
    expect(h.model.remaining()).toBe(1);
    expect(fs.readFileSync(path.join(h.workspace, 'film.js'), 'utf8')).toBe('// v1');
    expect(r.saves).toEqual(['write_file:film.js']);
    expect(r.savePoints).toBe(1);
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // Every request reached the stand-in through the gateway, charged to the turn's creator.
    expect(h.charger.list().map((c) => [c.creatorId, c.state])).toEqual([[CREATOR, 'closed'], [CREATOR, 'closed']]);
    expect(scratchLeft()).toEqual([]);
  });

  it('a whole video: voice, a draft with reports, frames, a refused final, a final, delivered', async () => {
    h.renderer.plans.push(
      { outcome: 'video', seconds: 21.5, reports: [{ check: 'bands', message: 'dark bands at the left and right edges, 64 px wide', from: 0, to: 21.5 }, { check: 'still', message: 'the picture hardly changes', from: 8, to: 9.5 }] },
      { outcome: 'technical', faults: [{ check: 'no_sound', message: 'the file has no audio track' }] },
      { outcome: 'video', seconds: 21.5 },
    );
    const beats = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 5 }];
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film.js', content: '// film' } }] },
      { tools: [{ name: 'make_voice', input: { text: 'You jump. Up you go, over the tower.' } }] },
      (req) => {
        expect(lastToolResults(req)[0].text).toMatch(/^Voice made: voice\.wav, .* word timings in words\.json\./);
        return { tools: [{ name: 'render_draft', input: { beats } }] };
      },
      (req) => {
        const [r] = lastToolResults(req);
        expect(r.isError).toBe(false);
        expect(r.text).toContain('Draft rendered: draft.mp4, 21.50 s.');
        expect(r.text).toContain('Reports (not faults');
        expect(r.text).toContain('- bands (0.00 s to 21.50 s): dark bands at the left and right edges, 64 px wide');
        expect(r.text).toContain('- still (8.00 s to 9.50 s): the picture hardly changes');
        return { tools: [{ name: 'look_at_frames', input: { seconds: [8.5, 9], video: 'draft' } }] };
      },
      (req) => {
        const [r] = lastToolResults(req);
        expect(r.images).toBe(2);
        expect(r.text).toContain('Frame of the draft at 8.50 s:');
        return { tools: [{ name: 'render_final', input: { beats } }] };
      },
      (req) => {
        const [r] = lastToolResults(req);
        expect(r.isError).toBe(true);
        expect(r.text).toContain('The final was REFUSED');
        expect(r.text).toContain('- no_sound: the file has no audio track');
        return { tools: [{ name: 'deliver_video', input: { summary: 'too early' } }] };
      },
      (req) => {
        expect(lastToolResults(req)[0].text).toContain('There is no final from this turn');
        return { tools: [{ name: 'render_final', input: { beats } }] };
      },
      { tools: [{ name: 'deliver_video', input: { summary: 'A 21-second jump over a tower.' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'Someone jumps over a tower.' });
    expect(r.outcome).toEqual({ kind: 'video', mp4Path: path.join(fs.realpathSync(h.workspace), 'final.mp4'), summary: 'A 21-second jump over a tower.' });
    expect(h.renderer.calls.map((c) => [c.kind, c.film, c.audio, c.words, c.beats])).toEqual([
      ['draft', 'film.js', 'voice.wav', 'words.json', beats], ['final', 'film.js', 'voice.wav', 'words.json', beats], ['final', 'film.js', 'voice.wav', 'words.json', beats],
    ]);
    expect(h.voice.calls[0].text).toBe('You jump. Up you go, over the tower.');
    expect(r.saves).toEqual(['write_file:film.js', 'render_draft', 'render_final:refused', 'render_final']);
    expect(h.model.remaining()).toBe(0);
  });

  it('a final made before the last write is not delivered', async () => {
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film.js', content: 'a' } }, { name: 'render_final', input: { beats: [{ shot: 'a', word: 0 }] } }, { name: 'write_file', input: { path: 'film.js', content: 'b' } }, { name: 'deliver_video', input: { summary: 's' } }] },
      (req) => {
        expect(lastToolResults(req)[3].text).toContain('changed after the last final');
        return { tools: [{ name: 'show_plan', input: { title: 'Where it stands', markdown: 'final needs a re-render' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x' });
    expect(r.outcome.kind).toBe('intermediate');
  });

  it('an agent that stops without an ending is prompted once, in the same run; it then asks', async () => {
    h.model.push(
      { text: 'Here is my thinking about the video.' },
      (req) => {
        expect(lastUserText(req)).toContain(CHOOSE_PROMPT);
        return { tools: [{ name: 'ask_creator', input: { question: 'Day or night?' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'A city at speed.' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'Day or night?' });
    expect(h.model.requests).toHaveLength(2);
    expect(h.logs.some((l) => l.event === 'turn.no_ending')).toBe(true);
  });

  it('an agent that stops twice without an ending: failed, ours, after one prompt', async () => {
    h.model.push({ text: 'Thinking.' }, { text: 'Still thinking.' }, { text: 'NEVER SENT' });
    const r = await turn(h, { kind: 'idea', text: 'A city at speed.' });
    expect(r.outcome).toMatchObject({ kind: 'failed', ours: true });
    expect((r.outcome as { reason: string }).reason).toMatch(/^no_ending/);
    expect(h.model.requests).toHaveLength(2);
  });

  it('a resume continues the conversation from the SessionRecordStore, on a fresh config folder and a moved workspace', async () => {
    h.model.push({ tools: [{ name: 'write_file', input: { path: 'film.js', content: '// v1' } }, { name: 'ask_creator', input: { question: 'Cat or dog?' } }] });
    const first = await turn(h, { kind: 'idea', text: 'A pet surfing a wave.' });
    expect(first.outcome).toEqual({ kind: 'question', text: 'Cat or dog?' });
    expect(h.store.appends.length).toBeGreaterThan(0);
    expect(scratchLeft()).toEqual([]);   // the first turn's local transcript is gone with its scratch folder

    const moved = h.newWorkspace();
    fs.cpSync(h.workspace, moved, { recursive: true });
    h.model.push((req) => {
      const text = allText(req);
      expect(text).toContain('A pet surfing a wave.');
      expect(text).toContain('Wrote film.js');
      expect(JSON.stringify(req.body.messages)).toContain(`${MCP_PREFIX}ask_creator`);
      expect(lastUserText(req)).toContain("The creator's answer:\nA cat.");
      return { tools: [{ name: 'read_file', input: { path: 'film.js' } }] };
    }, (req) => {
      expect(lastToolResults(req)[0].text).toContain('// v1');
      return { tools: [{ name: 'show_plan', input: { title: 'Cat surfing', markdown: '1. hook' } }] };
    });
    const loadsBefore = h.store.loads;
    const second = await turn(h, { kind: 'answer', text: 'A cat.' }, { sessionId: first.sessionId, workspace: moved });
    expect(second.outcome).toEqual({ kind: 'intermediate', title: 'Cat surfing', markdown: '1. hook' });
    expect(second.sessionId).toBe(first.sessionId);
    expect(h.store.loads).toBeGreaterThan(loadsBefore);
    expect(new Set(h.envs.map((e) => e.CLAUDE_CONFIG_DIR)).size).toBe(2);
  });

  it('a 402 mid-turn: out_of_credits with the session intact; after credits are added a resume completes', async () => {
    h.model.push((req) => { h.setBalance(0); return { tools: [{ name: 'write_file', input: { path: 'film.js', content: '// before the pause' } }] }; });
    const paused = await turn(h, { kind: 'idea', text: 'A rocket made of cheese.' });
    expect(paused.outcome).toEqual({ kind: 'out_of_credits' });
    expect(paused.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.model.requests).toHaveLength(1);           // the second request was refused at the gateway, not forwarded
    expect(h.charger.balance(CREATOR)).toBeLessThan(0); // the reply already sent was charged: a small deficit
    expect(fs.readFileSync(path.join(h.workspace, 'film.js'), 'utf8')).toBe('// before the pause');

    h.setBalance(50_000_000);
    h.model.push((req) => {
      expect(allText(req)).toContain('A rocket made of cheese.');
      expect(allText(req)).toContain('Wrote film.js');
      expect(lastUserText(req)).toContain('Credits were added');
      return { tools: [{ name: 'ask_creator', input: { question: 'Which cheese?' } }] };
    });
    const resumed = await turn(h, { kind: 'resume' }, { sessionId: paused.sessionId });
    expect(resumed.outcome).toEqual({ kind: 'question', text: 'Which cheese?' });
    expect(resumed.sessionId).toBe(paused.sessionId);
  });

  it('a tool refused for lack of credits, then the agent stops: out_of_credits, not prompted', async () => {
    h.voice.plans.push({ outcome: 'credits' });
    h.model.push(
      { tools: [{ name: 'make_voice', input: { text: 'Hello there.' } }] },
      (req) => {
        expect(lastToolResults(req)[0].text).toContain('No voice made: the balance does not cover the voice');
        return { text: 'I have to stop here.' };
      },
      { text: 'NEVER SENT' },
    );
    const r = await turn(h, { kind: 'idea', text: 'Hello.' });
    expect(r.outcome).toEqual({ kind: 'out_of_credits' });
    expect(h.model.requests).toHaveLength(2);
  });

  it('paths outside the workspace are refused, links included; media files are not the agent\'s to write', async () => {
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET-41');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(h.workspace, 'link.txt'));
    fs.symlinkSync(outside, path.join(h.workspace, 'linkdir'));
    const tries = [
      { name: 'write_file', input: { path: '../escape.txt', content: 'x' }, says: '".." part' },
      { name: 'write_file', input: { path: path.join(outside, 'abs.txt'), content: 'x' }, says: 'is absolute' },
      { name: 'read_file', input: { path: 'link.txt' }, says: 'passes through a link' },
      { name: 'write_file', input: { path: 'link.txt', content: 'overwrite' }, says: 'passes through a link' },
      { name: 'write_file', input: { path: 'linkdir/x.js', content: 'x' }, says: 'passes through a link' },
      { name: 'read_file', input: { path: 'linkdir/secret.txt' }, says: 'passes through a link' },
      { name: 'write_file', input: { path: 'a/../../b.js', content: 'x' }, says: '".." part' },
      { name: 'write_file', input: { path: 'final.mp4', content: 'fake video' }, says: 'is a media file' },
      { name: 'read_file', input: { path: 'sub\\..\\..\\x' }, says: 'backslash' },
    ];
    h.model.push(
      { tools: tries.map((t) => ({ name: t.name, input: t.input })) },
      (req) => {
        const rs = lastToolResults(req);
        expect(rs).toHaveLength(tries.length);
        rs.forEach((r, i) => {
          expect(r.isError, `${tries[i].name} ${JSON.stringify(tries[i].input)}`).toBe(true);
          expect(r.text).toContain(tries[i].says);
          expect(r.text).not.toContain('SECRET-41');
        });
        return { tools: [{ name: 'ask_creator', input: { question: 'ok?' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x' });
    expect(r.outcome.kind).toBe('question');
    expect(fs.readdirSync(outside)).toEqual(['secret.txt']);
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('SECRET-41');
    expect(fs.existsSync(path.join(h.root, 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(h.root, 'b.js'))).toBe(false);
    expect(fs.existsSync(path.join(h.workspace, 'final.mp4'))).toBe(false);
    expect(r.savePoints).toBe(0);
  });

  it('abort: the SDK run stops, the turn is failed (ours, aborted), the run credential is ended and the scratch folder removed', async () => {
    const ac = new AbortController();
    h.model.push(() => { setTimeout(() => ac.abort('creator cancelled'), 300); return { kind: 'hang', ms: 8_000 }; });
    const r = await turn(h, { kind: 'idea', text: 'A long one.' }, { signal: ac.signal });
    expect(r.outcome).toEqual({ kind: 'failed', reason: 'aborted', ours: true });
    expect(r.ms).toBeLessThan(6_000);   // the stand-in holds its reply for 8 s
    expect(scratchLeft()).toEqual([]);
    const token = h.envs[0].ANTHROPIC_API_KEY;
    const after = await send(h.gatewayUrl, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, false) });
    expect(after.status).toBe(401);
  });

  it('nothing leaves the SDK\'s processes but to the gateway: its environment, and its TCP connections while it runs', async () => {
    const gw = new URL(h.gatewayUrl);
    const peers = new Set<string>();
    const ownPid = process.pid;
    const descendants = () => {
      const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
      const kids = new Map<number, number[]>();
      for (const l of out.trim().split('\n')) { const [p, pp] = l.trim().split(/\s+/).map(Number); (kids.get(pp) ?? kids.set(pp, []).get(pp)!).push(p); }
      const s = new Set<number>(); const st = [ownPid];
      while (st.length) { const p = st.pop()!; for (const k of kids.get(p) ?? []) if (!s.has(k)) { s.add(k); st.push(k); } }
      return s;
    };
    let sampled = 0;
    const timer = setInterval(() => {
      try {
        const d = descendants();
        const out = execFileSync('ss', ['-tnpH'], { encoding: 'utf8' });
        for (const l of out.split('\n')) {
          const m = /users:\(\("([^"]+)",pid=(\d+)/.exec(l);
          if (!m || !d.has(Number(m[2]))) continue;
          sampled += 1;
          peers.add(l.trim().split(/\s+/)[4]);
        }
      } catch { /* best effort */ }
    }, 40);
    h.model.push({ delayMs: 1500, tools: [{ name: 'list_files', input: {} }] }, { delayMs: 1500, tools: [{ name: 'ask_creator', input: { question: 'q' } }] });
    const r = await turn(h, { kind: 'idea', text: 'x' });
    clearInterval(timer);
    expect(r.outcome.kind).toBe('question');
    // The environment: the gateway and the run credential, never the provider's key; quiet traffic forced.
    const env = h.envs[0];
    expect(env.ANTHROPIC_BASE_URL).toBe(h.gatewayUrl);
    expect(env.ANTHROPIC_API_KEY).not.toBe('sk-ant-runner-test-key');
    expect(Object.values(env).some((v) => v.includes('sk-ant-runner-test-key'))).toBe(false);
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(Object.keys(env).filter((k) => /^ANTHROPIC_/.test(k)).sort()).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']);
    expect(env.CLAUDE_CONFIG_DIR.startsWith(path.join(h.root, 'scratch'))).toBe(true);
    expect(env.HOME.startsWith(path.join(h.root, 'scratch'))).toBe(true);
    // The connections: the SDK's processes were seen connected, and only ever to the gateway.
    expect(sampled).toBeGreaterThan(0);
    expect([...peers]).toEqual([`${gw.hostname}:${gw.port}`]);
    expect(h.charger.list()).toHaveLength(h.model.requests.length);
  });

  it('notes: each frame mark in words with its frame attached, and reference pictures attached', async () => {
    fs.writeFileSync(path.join(h.workspace, 'final.mp4'), 'stand-in final');
    const refPath = path.join(h.root, 'ref-1.png');
    fs.writeFileSync(refPath, TINY_PNG);
    fs.writeFileSync(path.join(h.root, 'ref-2.txt'), 'not a picture');
    h.model.push((req) => {
      const t = lastUserText(req);
      expect(t).toContain("The creator's notes on the video:\nMake the jump bigger.");
      expect(t).toContain('1. At 0.20 s: GOOD (keep this)');
      expect(t).toContain('2. At 1.50 s: BAD (change this), about the region x 108 to 540 px, y 192 to 960 px of the 1080 x 1920 frame: "the tower is too small"');
      expect(t).toContain('Mark 1, the frame at 0.20 s:');
      expect(t).toContain('Reference picture ref-1:');
      expect(t).toContain('ref-2, ref-9 could not be attached');
      expect(lastUserImages(req)).toBe(3);   // two marked frames and one reference
      return { tools: [{ name: 'ask_creator', input: { question: 'Bigger by how much?' } }] };
    });
    const r = await turn(h, {
      kind: 'notes', text: 'Make the jump bigger.',
      frameMarks: [{ seconds: 1.5, verdict: 'bad', note: 'the tower is too small', region: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 } }, { seconds: 0.2, verdict: 'good' }],
      referenceIds: ['ref-1', 'ref-2', 'ref-9'],
    }, { references: [{ id: 'ref-1', path: refPath }, { id: 'ref-2', path: path.join(h.root, 'ref-2.txt') }] });
    expect(r.outcome.kind).toBe('question');
    expect(h.viewer.calls).toEqual([{ videoPath: path.join(fs.realpathSync(h.workspace), 'final.mp4'), seconds: [0.2, 1.5] }]);
  });

  it('a record that cannot be written is raised and the agent goes on (REQ-TECH-76)', async () => {
    h.store.failAppends = true;
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'q' } }] });
    const r = await turn(h, { kind: 'idea', text: 'x' });
    expect(r.outcome.kind).toBe('question');
    expect(h.logs.some((l) => l.event === 'session.mirror_error' && l.level === 'error')).toBe(true);
  });
});
