// lib/runner pieces that need no SDK process: settings, the turn's input checks, the workspace's path rules, the
// creator's message. (The SDK-backed behaviour is in tests/runner-turns.spec.ts and tests/req-prod-70.spec.ts.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { createSdkRunner, readRunnerConfig, imageMime, regionWords, userContent, MemorySessionRecordStore, StandInRenderer, StandInViewer, StandInVoice, TINY_PNG, defaultSystemPrompt } from '../lib/runner';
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
    const base = { projectId: 'p', creatorId: 'c', turnId: 't', sessionId: null, input: { kind: 'idea' as const, text: 'hi' }, workspaceDir: root, references: [], signal: new AbortController().signal };
    const hooks = { onSavePoint: async () => {} };
    const noModel = createSdkRunner({ gateway, sessions: store, tools, settings: { LOW_CREDITS_THRESHOLD: '1' } });
    expect((await noModel.runTurn(base, hooks)).outcome).toMatchObject({ kind: 'failed', ours: true, reason: expect.stringMatching(/^configuration: AGENT_MODEL/) });
    const ok = createSdkRunner({ gateway, sessions: store, tools, settings: { AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '1' } });
    expect((await ok.runTurn({ ...base, workspaceDir: 'relative/dir' }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/workspaceDir/) });
    expect((await ok.runTurn({ ...base, input: { kind: 'resume' } }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/resume needs the session/) });
    expect((await ok.runTurn({ ...base, input: { kind: 'idea', text: '  ' } }, hooks)).outcome).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/needs text/) });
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
  it('pictures are recognised by their bytes; regions read as fractions or pixels', () => {
    expect(imageMime(TINY_PNG)).toBe('image/png');
    expect(imageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageMime(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(imageMime(Buffer.from('not a picture'))).toBeNull();
    expect(regionWords({ x: 0, y: 0, w: 0.5, h: 0.25 })).toBe('the region x 0 to 540 px, y 0 to 480 px of the 1080 x 1920 frame');
    expect(regionWords({ x: 100, y: 200, w: 300, h: 400 })).toBe('the region x 100 to 400 px, y 200 to 600 px of the 1080 x 1920 frame');
  });

  it('marks with no video in the folder are still given in words', async () => {
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2);
    const blocks = await userContent({
      input: { kind: 'notes', text: '', frameMarks: [{ seconds: 3, verdict: 'bad', note: 'too dark' }] },
      references: [], workspaceDir: ws2, viewer: new StandInViewer(), signal: new AbortController().signal,
      balanceMicroCredits: 12_500_000, lowCreditsThresholdMicroCredits: 10_000_000,
    });
    expect(blocks).toHaveLength(1);
    const t = (blocks[0] as { text: string }).text;
    expect(t).toContain('1. At 3.00 s: BAD (change this): "too dark"');
    expect(t).toContain('There is no video in the project folder');
    expect(t).toContain('Balance: 12 credits.');
    expect(t).not.toContain('LOW CREDITS');
  });
});
