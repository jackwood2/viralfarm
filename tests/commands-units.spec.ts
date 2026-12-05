// lib/commands without Docker (REQ-PROD-72, REQ-TECH-79): the turn's command session on a stand-in host whose
// "container" is a folder and whose commands are functions (tests/helpers/commands-fakes.ts). What needs a real
// container (no network, no key, every process ended, the real copy) is tests/req-tech-79.spec.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import { CommandSession, bound, readCommandConfig, commandsEnabled, commandSessionsFromEnv, CommandConfigError, type CommandConfig } from '../lib/commands';
import type { BlockCharge } from '../lib/render/blocks';
import type { CommandRecord, CommandTurn } from '../lib/projects';
import { commandReplyText } from '../lib/runner/tools';
import { FolderHost } from './helpers/commands-fakes';

const roots: string[] = [];
const hosts: FolderHost[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); for (const h of hosts) h.cleanup(); });

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Test values only. Fractional seconds are allowed on a config object made by hand (the settings take whole seconds). */
const CFG: CommandConfig = { image: 'fake', timeoutSeconds: 5, maxOutputBytes: 1000, idleSeconds: 60, blockSeconds: 60, usdMicrosPerSecond: 10, blockUsdMicros: 600 };

function world(o: { cfg?: Partial<CommandConfig>; refuseFrom?: number; balanceBlocks?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cmd-unit-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(ws); fs.mkdirSync(scratch);
  const host = new FolderHost();
  hosts.push(host);
  const events: string[] = [];
  const charges: { container: string; n: number }[] = [];
  const records: CommandRecord[] = [];
  let left = o.balanceBlocks ?? Infinity;
  const chargeBlock = async (container: string, n: number): Promise<BlockCharge> => {
    events.push(`charge ${n}`);
    if (left <= 0) return { ok: false, message: 'the balance does not cover the next block' };
    left -= 1;
    charges.push({ container, n });
    return { ok: true, microCredits: 1_000_000 };
  };
  const ac = new AbortController();
  const turn: CommandTurn = {
    projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: scratch, signal: ac.signal,
    record: async (r) => { records.push(r); },
    log: (e) => { if (String(e.event).startsWith('command.container')) events.push(String(e.event)); },
  };
  const origStart = host.start.bind(host);
  host.start = async (s) => { events.push('start'); return origStart(s); };
  const session = new CommandSession({ host, turn, config: { ...CFG, ...(o.cfg ?? {}) }, chargeBlock });
  const write = (rel: string, data: string | Buffer) => { const f = path.join(ws, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  const run = (command: string, timeoutSeconds?: number) => session.run({ command, timeoutSeconds, signal: ac.signal });
  return { root, ws, host, session, events, charges, records, ac, write, run, setBalanceBlocks: (n: number) => { left = n; } };
}

describe('lib/commands settings', () => {
  it('every product value is required and named; the image has a default; the tool is off unless AGENT_COMMANDS=1', () => {
    const full = { COMMAND_TIMEOUT_SECONDS: '30', COMMAND_MAX_OUTPUT_BYTES: '4096', COMMAND_CONTAINER_IDLE_SECONDS: '120', COMMAND_BLOCK_SECONDS: '10', COMMAND_USD_MICROS_PER_SECOND: '7' };
    expect(readCommandConfig(full)).toEqual({ image: 'viralfarm-worker:test', timeoutSeconds: 30, maxOutputBytes: 4096, idleSeconds: 120, blockSeconds: 10, usdMicrosPerSecond: 7, blockUsdMicros: 70, maxUnconfirmedSeconds: 15 }); // R-2: the shared rule's setting, default 15
    for (const k of Object.keys(full)) {
      const env: Record<string, string> = { ...full };
      delete env[k];
      expect(() => readCommandConfig(env)).toThrow(new RegExp(`${k} is not set`));
    }
    expect(() => readCommandConfig({ ...full, COMMAND_TIMEOUT_SECONDS: '1.5' })).toThrow(CommandConfigError);
    expect(() => readCommandConfig({ ...full, COMMAND_IMAGE: 'Bad Image' })).toThrow(/COMMAND_IMAGE/);
    expect(readCommandConfig({ ...full, COMMAND_IMAGE: 'viralfarm-worker:cmd' }).image).toBe('viralfarm-worker:cmd');
    expect(commandsEnabled({})).toBe(false);
    expect(commandsEnabled({ AGENT_COMMANDS: 'yes' })).toBe(false);
    expect(commandsEnabled({ AGENT_COMMANDS: '1' })).toBe(true);
    expect(commandSessionsFromEnv({ db: null as never, env: full })).toBeNull();
  });

  it('output is cut to the limit, stdout and stderr together, stderr keeping up to half', () => {
    expect(bound('abc', 'de', 10)).toEqual({ stdout: 'abc', stderr: 'de', outputTruncated: false });
    expect(bound('a'.repeat(20), 'b'.repeat(20), 10)).toEqual({ stdout: 'aaaaa', stderr: 'bbbbb', outputTruncated: true });
    expect(bound('a'.repeat(20), 'b', 10)).toEqual({ stdout: 'aaaaaaaaa', stderr: 'b', outputTruncated: true });
    expect(bound('a', 'b'.repeat(20), 10)).toEqual({ stdout: 'a', stderr: 'bbbbbbbbb', outputTruncated: true });
  });
});

describe('lib/commands one session per turn', () => {
  // Fix day 2 (docs/verification/day2-2026-12-05.md section 3, fault 1): the container now starts BEFORE block 1 is
  // charged (lib/render's block clock `open`), so one that cannot start costs nothing. Old title: "nothing starts until
  // the first command; block 1 is charged before the container starts; the step cost is told once".
  it('nothing starts until the first command; the container starts, then block 1 is charged; the step cost is told once', async () => {
    const w = world();
    w.write('film/film.js', 'film');
    w.host.commands.set('true', () => ({}));
    expect(w.host.starts).toHaveLength(0);
    const a = await w.run('true');
    expect(a.ended).toBe('exit');
    expect(w.events.filter((e) => e === 'start' || e.startsWith('charge')).slice(0, 2)).toEqual(['start', 'charge 1']);
    expect(w.host.starts[0]).toMatchObject({ stage: 'command', image: 'fake', namePrefix: 'vf-cmd-' });
    expect(w.host.starts[0].gpu).toBeUndefined();
    expect(w.host.starts[0].env).toBeUndefined();
    expect(w.host.starts[0].allowList).toBeUndefined();
    expect(a.costMicroCredits).toBe(1_000_000);
    const b = await w.run('true');
    expect(b.costMicroCredits).toBe(0);
    expect(w.host.started).toHaveLength(1);
    await w.session.close('test');
    expect(w.host.live()).toHaveLength(0);
  });

  // Fix day 2: old title "block 1 refused: no container is started and the command ends `credits`" (it is now started
  // first, and removed when block 1 is refused).
  it('block 1 refused: the container is removed before any command ran and the command ends `credits`', async () => {
    const w = world({ balanceBlocks: 0 });
    w.host.commands.set('true', () => ({}));
    const r = await w.run('true');
    expect(r.ended).toBe('credits');
    expect(r.message).toMatch(/does not cover.*removed before the command ran/);
    expect(r.costMicroCredits).toBe(0);
    expect(w.host.starts).toHaveLength(1);
    expect(w.host.live()).toHaveLength(0);
    expect(w.host.started[0].commands).toEqual([]);
    await w.session.close('test');
  });

  it('a later block refused while a command runs: the container is destroyed and the command ends `credits`', async () => {
    const w = world({ cfg: { blockSeconds: 0.2, timeoutSeconds: 10 }, balanceBlocks: 2 });
    w.host.commands.set('long', () => new Promise(() => {}));
    const r = await w.run('long');
    expect(r.ended).toBe('credits');
    expect(r.message).toMatch(/does not cover/);
    expect(r.costMicroCredits).toBe(2_000_000);
    expect(w.host.live()).toHaveLength(0);
    expect(w.charges.map((c) => c.n)).toEqual([1, 2]);
    await w.session.close('test');
  });

  it('the container lives on between commands and is charged while it does; the idle limit ends it; the next command starts another', async () => {
    const w = world({ cfg: { blockSeconds: 0.25, idleSeconds: 0.6 } });
    w.host.commands.set('make', (dir) => { fs.mkdirSync(path.join(dir, 'work'), { recursive: true }); fs.writeFileSync(path.join(dir, 'work/a.txt'), 'made'); return {}; });
    w.host.commands.set('read', (dir) => ({ stdout: fs.readFileSync(path.join(dir, 'work/a.txt'), 'utf8') }));
    await w.run('make');
    await sleep(1200);
    expect(w.host.live()).toHaveLength(0);
    expect(w.events).toContain('command.container_ended');
    const blocksFirst = w.charges.filter((c) => c.container === w.host.starts[0].jobId).length;
    expect(blocksFirst).toBeGreaterThanOrEqual(3);    // 0.6 s of idle at least, in 0.25 s blocks
    expect(blocksFirst).toBeLessThanOrEqual(6);
    const r = await w.run('read');
    expect(r.stdout).toBe('made');                    // the brought-back file went into the new container
    expect(w.host.started).toHaveLength(2);
    expect(w.host.started[1].copyIns[0]).toContain('work/a.txt');
    await w.session.close('test');
    expect(w.host.live()).toHaveLength(0);
  });

  it('the turn\'s signal (a stop, a lost lease) destroys the container at once, mid-command too', async () => {
    const w = world({ cfg: { timeoutSeconds: 30 } });
    w.host.commands.set('long', () => new Promise(() => {}));
    const p = w.run('long');
    await sleep(100);
    w.ac.abort();
    const r = await p;
    expect(r.ended).toBe('stopped');
    expect(w.host.live()).toHaveLength(0);
    expect((await w.run('long')).ended).toBe('stopped');
    expect(w.host.started).toHaveLength(1);
  });

  it('close during the first block\'s charge starts nothing', async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = new CommandSession({
      host: w.host, config: CFG,
      turn: { projectId: 'p', creatorId: 'c', turnId: 't2', workspaceDir: w.ws, scratchDir: path.join(w.root, 'scratch'), signal: new AbortController().signal, record: async () => {} },
      chargeBlock: async () => { await gate; return { ok: true, microCredits: 1 }; },
    });
    w.host.commands.set('true', () => ({}));
    const p = s.run({ command: 'true', signal: new AbortController().signal });
    await sleep(50);
    const closing = s.close('turn ended');
    release();
    await closing;
    expect((await p).ended).toBe('stopped');
    await sleep(50);
    expect(w.host.live()).toHaveLength(0);
  });

  it('a time limit ends the command (`timeout`); a command past the limit asked is held to COMMAND_TIMEOUT_SECONDS', async () => {
    const w = world({ cfg: { timeoutSeconds: 1 } });
    w.host.commands.set('long', () => new Promise(() => {}));
    const t0 = Date.now();
    const r = await w.run('long', 100);
    expect(r.ended).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.exitCode).toBeNull();
    await w.session.close('test');
  });

  it('each command is recorded: what was run (bounded), how long, how it ended', async () => {
    const w = world();
    w.host.commands.set('true', () => ({}));
    w.host.commands.set('fail', () => ({ exitCode: 3, stderr: 'no' }));
    const long = `true ${'x'.repeat(5000)}`;
    w.host.commands.set(long, () => ({}));
    await w.run('true');
    await w.run('fail');
    await w.run(long);
    await w.run('');
    expect(w.records.map((r) => [r.seq, r.ended, r.exitCode])).toEqual([[1, 'exit', 0], [2, 'exit', 3], [3, 'exit', 0], [4, 'error', null]]);
    expect(Buffer.byteLength(w.records[2].command)).toBe(4096);
    for (const r of w.records) expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(w.records[0].container).toBe(w.host.starts[0].jobId);
    await w.session.close('test');
  });
});

describe('lib/commands what a command\'s files become', () => {
  it('outside the layout: brought back (and removed when the command removes them); inside it: undone, never brought back', async () => {
    const w = world();
    w.write('film/film.js', 'the film');
    w.write('voice/narration.wav', 'RIFF voice');
    w.write('renders/final.mp4', 'the real final');
    w.write('renders/draft.mp4', 'the real draft');
    w.host.commands.set('attack', (dir) => {
      fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'work/cut.wav'), 'cut');
      fs.writeFileSync(path.join(dir, 'frame.png'), 'png');
      fs.writeFileSync(path.join(dir, 'film/film.js'), 'changed by a command');
      fs.writeFileSync(path.join(dir, 'film/extra.js'), 'new film file');
      fs.writeFileSync(path.join(dir, 'renders/final.mp4'), 'forged');
      fs.rmSync(path.join(dir, 'voice/narration.wav'));
      fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'references/x.png'), 'planted');
      fs.symlinkSync('/etc/passwd', path.join(dir, 'renders/draft2.mp4'));
      fs.symlinkSync('/etc', path.join(dir, 'work/etc'));
      return {};
    });
    const r = await w.run('attack');
    expect(r.ended).toBe('exit');
    expect(r.broughtBack.sort()).toEqual(['frame.png', 'work/cut.wav']);
    expect(r.notBroughtBack.map((x) => x.path).sort()).toEqual(['film/extra.js', 'film/film.js', 'references/x.png', 'renders/draft2.mp4', 'renders/final.mp4', 'voice/narration.wav', 'work/etc'].sort());
    expect(r.notBroughtBack.find((x) => x.path === 'film/film.js')!.why).toMatch(/write_file only/);
    expect(r.notBroughtBack.find((x) => x.path === 'work/etc')!.why).toMatch(/link/);
    // our side: unchanged
    expect(fs.readFileSync(path.join(w.ws, 'film/film.js'), 'utf8')).toBe('the film');
    expect(fs.existsSync(path.join(w.ws, 'film/extra.js'))).toBe(false);
    expect(fs.readFileSync(path.join(w.ws, 'renders/final.mp4'), 'utf8')).toBe('the real final');
    expect(fs.readFileSync(path.join(w.ws, 'voice/narration.wav'), 'utf8')).toBe('RIFF voice');
    expect(fs.existsSync(path.join(w.ws, 'references'))).toBe(false);
    expect(fs.readFileSync(path.join(w.ws, 'work/cut.wav'), 'utf8')).toBe('cut');
    // the container: undone
    const c = w.host.started[0];
    expect(fs.readFileSync(path.join(c.dir, 'film/film.js'), 'utf8')).toBe('the film');
    expect(fs.existsSync(path.join(c.dir, 'film/extra.js'))).toBe(false);
    expect(fs.readFileSync(path.join(c.dir, 'renders/final.mp4'), 'utf8')).toBe('the real final');
    expect(fs.readFileSync(path.join(c.dir, 'voice/narration.wav'), 'utf8')).toBe('RIFF voice');
    expect(fs.existsSync(path.join(c.dir, 'references/x.png'))).toBe(false);

    w.host.commands.set('tidy', (dir) => { fs.rmSync(path.join(dir, 'work/cut.wav')); return {}; });
    const t = await w.run('tidy');
    expect(t.removed).toEqual(['work/cut.wav']);
    expect(fs.existsSync(path.join(w.ws, 'work/cut.wav'))).toBe(false);
    expect(fs.existsSync(path.join(w.ws, 'frame.png'))).toBe(true);
    await w.session.close('test');
  });

  it('two commands share the files without a second copy-in; only what our tools changed since goes in', async () => {
    const w = world();
    w.write('film/film.js', 'v1');
    w.write('renders/draft.mp4', 'draft 1');
    w.host.commands.set('true', () => ({}));
    await w.run('true');
    await w.run('true');
    const c = w.host.started[0];
    expect(c.copyIns).toEqual([['film/film.js', 'renders/draft.mp4']]);
    w.write('renders/draft.mp4', 'draft 2, longer');   // the render tool rendered again
    await w.run('true');
    expect(c.copyIns).toEqual([['film/film.js', 'renders/draft.mp4'], ['renders/draft.mp4']]);
    expect(c.manifest.get('renders/draft.mp4')).toBe(sha('draft 2, longer'));
    await w.session.close('test');
  });

  it('a file the copy-in guard refuses is left out; the others still go in', async () => {
    const w = world();
    w.write('film/film.js', 'ok');
    w.write('film/bad.js', 'refused');
    w.host.refuseInCopy = (n) => n === 'film/bad.js';
    w.host.commands.set('ls', (dir) => ({ stdout: fs.readdirSync(path.join(dir, 'film')).sort().join(',') }));
    const r = await w.run('ls');
    expect(r.stdout).toBe('film.js');
    await w.session.close('test');
  });
});

describe('run_command\'s reply text', () => {
  const base = { exitCode: 0, stdout: '', stderr: '', outputTruncated: false, durationMs: 1234, costMicroCredits: 0, broughtBack: [], removed: [], notBroughtBack: [] };
  it('says how it ended, the output, what came back and what did not', () => {
    const t = commandReplyText({ ...base, ended: 'exit', stdout: 'hello', stderr: 'warn', outputTruncated: true, broughtBack: ['work/a.png'], removed: ['work/b'], notBroughtBack: [{ path: 'film/x.js', why: 'film/ is written with write_file only' }] }, 30);
    expect(t).toContain('Exit code 0, 1.2 s.');
    expect(t).toContain('stdout:\nhello');
    expect(t).toContain('stderr:\nwarn');
    expect(t).toMatch(/output was cut/);
    expect(t).toContain('In the project folder now: work/a.png.');
    expect(t).toContain('Removed from the project folder: work/b.');
    expect(t).toContain('- film/x.js: film/ is written with write_file only');
    expect(commandReplyText({ ...base, ended: 'timeout', exitCode: null }, 30)).toMatch(/TIMED OUT after 1\.2 s \(the limit is 30 s\): every process it started was killed/);
    expect(commandReplyText({ ...base, ended: 'credits', exitCode: null, message: 'the balance does not cover it' }, 30)).toMatch(/^Not finished: the balance does not cover it\./);
  });
});
