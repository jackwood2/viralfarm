// lib/runner pieces that need no SDK process: settings, the turn's input checks, the workspace's path rules, the
// creator's message. (The SDK-backed behaviour is in tests/runner-turns.spec.ts and tests/req-prod-70.spec.ts.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import { createSdkRunner, readRunnerConfig, imageMime, regionWords, userContent, MemorySessionRecordStore, StandInRenderer, StandInViewer, StandInVoice, TINY_PNG, defaultSystemPrompt, placeholderMp4, type RunTurnInput } from '../lib/runner';
import { looksLikeMp4 } from '../lib/projects/media';
import { listFiles, readText, writeText, resolveInside } from '../lib/runner/workspace';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-runner-units-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('lib/runner settings', () => {
  it('AGENT_MODEL and LOW_CREDITS_THRESHOLD are required; the rest are checked', () => {
    expect(() => readRunnerConfig({ LOW_CREDITS_THRESHOLD: '5' })).toThrow(/AGENT_MODEL/);
    expect(() => readRunnerConfig({ AGENT_MODEL: 'claude-haiku-5-5' })).toThrow(/LOW_CREDITS_THRESHOLD/);
    expect(() => readRunnerConfig({ AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '-1' })).toThrow(/whole number/);
    expect(() => readRunnerConfig({ AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '1', AGENT_EFFORT: 'huge' })).toThrow(/AGENT_EFFORT/);
    expect(readRunnerConfig({ AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '25', AGENT_MAX_OUTPUT_TOKENS: '8000', AGENT_EFFORT: 'low' })).toEqual({
      model: 'claude-haiku-5-5', lowCreditsThresholdMicroCredits: 25_000_000, effort: 'low', maxOutputTokens: 8000, maxTurns: 200, promptCache1h: false,
    });
  });

  it('a turn with bad settings or bad input fails (ours) before any process starts', async () => {
    const store = new MemorySessionRecordStore();
    const tools = { renderer: new StandInRenderer(), voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: async () => 1 };
    const issued: string[] = [];
    const gateway = { issueRunCredential: () => { issued.push('x'); return 'x'; }, endRun: () => {}, agentEnvironment: () => ({}) };
    const base: RunTurnInput = { projectId: 'p', creatorId: 'c', turnId: 't', sessionId: null, input: { kind: 'idea', text: 'hi', wants: 'video' }, recap: null, marked: null, workspaceDir: root, references: [], signal: new AbortController().signal };
    const hooks = { onSavePoint: async () => {}, onToolOutput: async () => {} };
    const noModel = createSdkRunner({ gateway, sessions: store, tools, settings: { LOW_CREDITS_THRESHOLD: '1' } });
    expect((await noModel.runTurn(base, hooks)).outcome).toMatchObject({ kind: 'failed', ours: true, reason: expect.stringMatching(/^configuration: AGENT_MODEL/) });
    const ok = createSdkRunner({ gateway, sessions: store, tools, settings: { AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '1' } });
    expect((await ok.runTurn({ ...base, workspaceDir: 'relative/dir' }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/workspaceDir/) });
    expect((await ok.runTurn({ ...base, input: { kind: 'resume' } }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/resume needs the session/) });
    expect((await ok.runTurn({ ...base, input: { kind: 'idea', text: '  ', wants: 'video' } }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/needs text/) });
    expect((await ok.runTurn({ ...base, input: { kind: 'idea', text: 'x' } as never }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/wants must be video or intermediate/) });
    expect((await ok.runTurn({ ...base, sessionId: 's1', recap: 'before' }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/recap is for a new conversation/) });
    expect((await ok.runTurn({ ...base, recap: '  ' }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/recap must be null or text/) });
    const ac = new AbortController(); ac.abort();
    expect((await ok.runTurn({ ...base, signal: ac.signal }, hooks)).outcome).toEqual({ kind: 'failed', reason: 'aborted', ours: true });
    expect(issued).toEqual([]);
  });

  it('the system prompt is the instructions followed by the engine guide', () => {
    const p = defaultSystemPrompt();
    expect(p.startsWith("You are ViralFarm's video maker.")).toBe(true);
    expect(p).toContain('# The engine guide\n\n# Writing a short against this engine');
    expect(p).not.toMatch(/\$\s?\d|USD|dollar/i);   // no internal costs in money
  });
});

describe('lib/runner workspace paths', () => {
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  it('writes and reads inside; makes folders; refuses escapes, absolute paths, links, media and oversize', () => {
    expect(writeText(ws, 'scenes/a.js', 'A')).toEqual({ path: 'scenes/a.js', bytes: 1 });
    expect(readText(ws, './scenes/a.js').text).toBe('A');
    for (const bad of ['', '..', '../x', 'a/../../x', '/etc/hostname', 'C:/x', 'a\\b', 'a\0b', '.']) expect(() => resolveInside(ws, bad), bad).toThrow();
    fs.symlinkSync('/etc', path.join(ws, 'etc'));
    expect(() => readText(ws, 'etc/hostname')).toThrow(/link/);
    expect(() => writeText(ws, 'etc/x', 'x')).toThrow(/link/);
    expect(() => writeText(ws, 'clip.MP4', 'x')).toThrow(/media/);
    expect(() => writeText(ws, 'big.js', 'x'.repeat(512 * 1024 + 1))).toThrow(/bytes/);
    fs.writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([0, 1, 2, 255]));
    expect(() => readText(ws, 'bin.dat')).toThrow(/not text/);
    expect(listFiles(ws).entries.map((e) => [e.path, e.link])).toEqual([['bin.dat', false], ['etc', true], ['scenes/a.js', false]]);
  });
});

describe('lib/runner the creator\'s message', () => {
  it('pictures are recognised by their bytes; regions are fractions of the picture, told also in pixels', () => {
    expect(imageMime(TINY_PNG)).toBe('image/png');
    expect(imageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageMime(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(imageMime(Buffer.from('not a picture'))).toBeNull();
    expect(regionWords({ x: 0, y: 0, w: 0.5, h: 0.25 })).toBe('the region from 0% to 50% across and 0% to 25% down (x 0 to 540 px, y 0 to 480 px of the 1080 x 1920 frame)');
    expect(regionWords({ x: 100, y: 200, w: 300, h: 400 })).toBe('a region that does not lie within the picture (ignore it)');
    expect(regionWords({ x: 0.8, y: 0, w: 0.5, h: 0.1 })).toBe('a region that does not lie within the picture (ignore it)');
  });

  it('marks whose frames could not be taken are still given in words; the recap comes first, on its own', async () => {
    const blocks = await userContent({
      input: { kind: 'notes', text: '', frameMarks: [{ seconds: 3, verdict: 'bad', note: 'too dark' }], wants: 'intermediate' },
      recap: 'What happened before, in order:\n1. The creator asked for a dark city.',
      marked: { fileId: 'v', codeVersion: null, frames: [] },
      references: [], balanceMicroCredits: 12_500_000, lowCreditsThresholdMicroCredits: 10_000_000,
    });
    expect(blocks).toHaveLength(1);
    const t = (blocks[0] as { text: string }).text;
    expect(t.startsWith("This project's earlier conversation could not be restored; this is a new conversation. What happened before (from ViralFarm's records, not from the creator):\nWhat happened before, in order:\n1. The creator asked for a dark city.\n\nThe creator's notes on the video:\n(no text)")).toBe(true);
    expect(t).toContain('Marks on frames of the latest video:\n1. At 3.00 s: BAD (change this): "too dark"');
    expect(t).toContain('(The marked frames could not be attached.)');
    expect(t).toContain('The creator wants back: an intermediate result first');
    expect(t).toContain('Balance: 12 credits.');
    expect(t).not.toContain('LOW CREDITS');
  });

  it('a resume says what to do; with a recap, to carry on from the saved files', async () => {
    const plain = await userContent({ input: { kind: 'resume' }, recap: null, marked: null, references: [], balanceMicroCredits: null, lowCreditsThresholdMicroCredits: 0 });
    expect((plain[0] as { text: string }).text).toBe('Credits were added (or the work was interrupted). Go on from where you stopped; your files are as you left them.');
    const fresh = await userContent({ input: { kind: 'resume' }, recap: 'R', marked: null, references: [], balanceMicroCredits: null, lowCreditsThresholdMicroCredits: 0 });
    expect((fresh[0] as { text: string }).text).toMatch(/^This project's earlier conversation could not be restored.*\nR\n\nCarry on with the work from the saved files in the project folder\.$/s);
  });
});

describe('lib/runner stand-ins', () => {
  it('the stand-in renderer writes under renders/ a file the control plane takes for an mp4, and reports its hash', async () => {
    const ws = fs.mkdtempSync(path.join(root, 'r-'));
    const r = await new StandInRenderer().render({ kind: 'final', projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, film: 'film/film.js', audio: 'voice/n.wav', words: 'voice/n.words.json', beats: [{ shot: 'a', word: 0 }], signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, mp4Path: 'renders/final.mp4' });
    const b = fs.readFileSync(path.join(ws, 'renders/final.mp4'));
    const isMp4 = (file: string) => { const fd = fs.openSync(file, 'r'); try { return looksLikeMp4(fd); } finally { fs.closeSync(fd); } };
    expect(isMp4(path.join(ws, 'renders/final.mp4'))).toBe(true);
    fs.writeFileSync(path.join(ws, 'p.mp4'), placeholderMp4('x'));
    expect(isMp4(path.join(ws, 'p.mp4'))).toBe(true);
    expect((r as { sha256: string }).sha256).toBe(createHash('sha256').update(b).digest('hex'));
  });

  it('the stand-in voice writes voice/<name>.wav and voice/<name>.words.json in the engine\'s format', async () => {
    const ws = fs.mkdtempSync(path.join(root, 'v-'));
    const r = await new StandInVoice().speak({ projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, text: 'one two', name: 'intro', signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, audio: { path: 'voice/intro.wav' }, words: { path: 'voice/intro.words.json' } });
    expect(JSON.parse(fs.readFileSync(path.join(ws, 'voice/intro.words.json'), 'utf8')).map((x: { w: string }) => x.w)).toEqual(['one', 'two']);
  });
});
