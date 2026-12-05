// Fix of the command tool's money and record faults of docs/verification/day2-2026-12-05.md section 3 (faults 1 to 4),
// and tests that kill the mutation survivors that report's section 6 names for slice C (S11, S22, S25, C2, T1 to T6).
// lib/commands' own stand-in host (tests/helpers/commands-fakes.ts): a folder per "container", commands are functions.
// The same faults against real containers: tests/commands-fix-day2-container.spec.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { CommandSession, COMMAND_MAX_BYTES, COMMAND_RECORD_MAX_BYTES, readCommandConfig, CommandConfigError, type CommandConfig } from '../lib/commands';
import type { BlockCharge } from '../lib/render/blocks';
import type { CommandRecord, CommandRun, TurnCommands } from '../lib/projects';
import { turnServer, newTurnState, MAX_SHOWN_IMAGE_BYTES, type TurnContext, type TurnState } from '../lib/runner/tools';
import { StandInRenderer, StandInViewer, StandInVoice, TINY_PNG } from '../lib/runner';
import { FolderHost } from './helpers/commands-fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const hosts: FolderHost[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); for (const h of hosts) h.cleanup(); });

/** Test values only, none a product decision. */
const CFG: CommandConfig = { image: 'fake', timeoutSeconds: 30, maxOutputBytes: 1000, idleSeconds: 60, blockSeconds: 1, usdMicrosPerSecond: 10, blockUsdMicros: 10 };

type Charger = (container: string, n: number) => Promise<BlockCharge>;
const paid: Charger = async () => ({ ok: true, microCredits: 1_000_000 });

function world(o: { charge?: Charger; cfg?: Partial<CommandConfig>; canCover?: (container: string, pending: number[], blockMicroCredits: number) => Promise<boolean> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cmd-fixd2-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(path.join(ws, 'film'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'renders'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'film', 'film.js'), '// v1');
  fs.writeFileSync(path.join(ws, 'renders', 'draft.mp4'), 'draft-1');
  fs.mkdirSync(scratch);
  const host = new FolderHost();
  hosts.push(host);
  const records: CommandRecord[] = [];
  const charges: { container: string; n: number }[] = [];
  const logs: Record<string, unknown>[] = [];
  const ac = new AbortController();
  const charge = o.charge ?? paid;
  const session = new CommandSession({
    host, config: { ...CFG, ...o.cfg },
    chargeBlock: async (c, n) => { charges.push({ container: c, n }); return charge(c, n); },
    ...(o.canCover ? { canCover: o.canCover } : {}),
    turn: { projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: scratch, signal: ac.signal, record: async (r) => { records.push(r); }, log: (e) => { logs.push(e); } },
  });
  return { ws, host, session, records, charges, logs, ac, run: (command: string) => session.run({ command, signal: ac.signal }) };
}

describe('fault 1 (medium): a container that cannot start costs nothing', () => {
  it('the image missing (ViralFarm\'s fault): three tries, three plain errors, no block charged, nothing left running', async () => {
    const w = world();
    w.host.failStart = new Error('docker: no such image');
    const rs = [await w.run('true'), await w.run('true'), await w.run('true')];
    expect(rs.map((r) => r.ended)).toEqual(['error', 'error', 'error']);
    expect(rs[0].message).toMatch(/could not be started \(ViralFarm's fault\).*no such image/);
    expect(rs.map((r) => r.costMicroCredits)).toEqual([0, 0, 0]);
    expect(w.charges).toEqual([]);
    expect(w.host.starts).toHaveLength(3);
    expect(w.session.running).toBe(false);
    expect(w.session.chargedMicroCredits).toBe(0);
    // the machine back: the next command starts a container and pays block 1
    w.host.failStart = undefined;
    w.host.commands.set('true', () => ({}));
    const ok = await w.run('true');
    expect(ok.ended).toBe('exit');
    expect(w.charges.map((c) => c.n)).toEqual([1]);
    await w.session.close('end');
  });

  it('the container starts BEFORE block 1 is charged; block 1 refused: the container is removed and the command ends `credits`', async () => {
    const order: string[] = [];
    const w = world({ charge: async (_c, n) => { order.push(`charge ${n}`); return { ok: false, message: 'the balance does not cover the next block' }; } });
    const start = w.host.start.bind(w.host);
    w.host.start = async (s) => { order.push('start'); return start(s); };
    const r = await w.run('true');
    expect(r.ended).toBe('credits');
    expect(r.message).toMatch(/does not cover/);
    expect(order).toEqual(['start', 'charge 1']);
    expect(w.host.started).toHaveLength(1);
    expect(w.host.live()).toEqual([]);
    expect(r.costMicroCredits).toBe(0);
    await w.session.close('end');
  });

  it('the turn closed while the container starts: it is removed, nothing is charged', async () => {
    const w = world();
    w.host.startMs = 300;
    w.host.commands.set('true', () => ({}));
    const p = w.run('true');
    await sleep(50);
    await w.session.close('the turn ended');
    const r = await p;
    expect(r.ended).toBe('stopped');
    await sleep(400);
    expect(w.charges).toEqual([]);
    expect(w.host.live()).toEqual([]);
  });
});

describe('fault 4 (low): a slow block charge, then refused, does not leave the container running unpaid', () => {
  const slowThenRefused: Charger = async (_c, n) => {
    if (n === 1) return { ok: true, microCredits: 1_000_000 };
    await sleep(4000);
    return { ok: false, message: 'the balance does not cover the next block' };
  };

  it('with the balance check (as the production factory wires it): stopped within the grace, `credits`, the turn told', async () => {
    const asked: number[][] = [];
    const w = world({ charge: slowThenRefused, canCover: async (_c, pending, price) => { asked.push(pending); expect(price).toBe(1_000_000); return false; } });
    w.host.commands.set('long', () => sleep(20_000).then(() => ({ stdout: 'done' })));
    const t0 = Date.now();
    const r = await w.run('long');
    const ran = Date.now() - t0;
    expect(r.ended).toBe('credits');
    expect(r.message).toMatch(/does not cover/);
    expect(ran).toBeLessThan(1600);       // block 1 (1 s) and the grace (100 ms), the stop
    expect(asked).toEqual([[2]]);
    expect(w.host.live()).toEqual([]);
    await w.session.close('end');
  }, 30_000);

  it('without a balance check: stopped half a block after the unanswered charge was made, an error that says why', async () => {
    const w = world({ charge: slowThenRefused });
    w.host.commands.set('long', () => sleep(20_000).then(() => ({ stdout: 'done' })));
    const t0 = Date.now();
    const r = await w.run('long');
    const ran = Date.now() - t0;
    expect(r.ended).toBe('error');
    expect(r.message).toMatch(/not confirmed.*stopped so as not to run unpaid/);
    expect(ran).toBeGreaterThanOrEqual(1400);
    expect(ran).toBeLessThan(2000);
    expect(w.host.live()).toEqual([]);
    // the refusal that comes later is the turn's: the next command is refused for credits (block 1 of a new container)
    await sleep(3000);
    await w.session.close('end');
  }, 30_000);

  it('a charge that throws (the database down): the container is stopped and the reply says it was ViralFarm\'s fault, not the creator\'s credits', async () => {
    const w = world({ charge: async (_c, n) => { if (n === 1) return { ok: true, microCredits: 1 }; throw new Error('connection refused'); } });
    w.host.commands.set('long', () => sleep(20_000).then(() => ({})));
    const r = await w.run('long');
    expect(r.ended).toBe('error');
    expect(r.message).toMatch(/could not be charged.*ViralFarm's fault/);
    expect(w.host.live()).toEqual([]);
    await w.session.close('end');
  }, 30_000);
});

describe('fault 2 (low): a copy-in that fails replaces the container', () => {
  it('our render cannot be copied in (the command made renders/ read-only): a new container with the whole project folder, the command runs, the old one is gone', async () => {
    const w = world();
    w.host.commands.set('true', () => ({}));
    w.host.commands.set('cat renders/draft.mp4', (dir) => ({ stdout: fs.readFileSync(path.join(dir, 'renders/draft.mp4'), 'utf8') }));
    expect((await w.run('true')).ended).toBe('exit');
    const first = w.host.started[0];
    w.host.failCopyIn = (c) => c === first;
    fs.writeFileSync(path.join(w.ws, 'renders', 'draft.mp4'), 'draft-2');   // our render tool made a new draft
    const r = await w.run('cat renders/draft.mp4');
    expect(r.ended).toBe('exit');
    expect(r.message).toBeUndefined();
    expect(r.stdout).toBe('draft-2');
    expect(w.host.started).toHaveLength(2);
    expect(first.destroyed).toBe(true);
    expect(w.host.started[1].copyIns[0]).toEqual(['film/film.js', 'renders/draft.mp4']);
    expect(w.session.running).toBe(true);
    expect(w.logs.some((e) => e.event === 'command.container_replaced')).toBe(true);
    await w.session.close('end');
  });

  it('a copy-in that fails in the new container too: the command is refused plainly, no third container, nothing left running', async () => {
    const w = world();
    w.host.commands.set('true', () => ({}));
    expect((await w.run('true')).ended).toBe('exit');
    w.host.failCopyIn = () => true;
    fs.writeFileSync(path.join(w.ws, 'renders', 'draft.mp4'), 'draft-2');
    const r = await w.run('true');
    expect(r.ended).toBe('error');
    expect(r.message).toMatch(/could not be copied into the command container/);
    expect(w.host.started).toHaveLength(2);
    expect(w.host.live()).toEqual([]);
    expect(w.session.running).toBe(false);
    // the cause gone, the next command works in a third container
    w.host.failCopyIn = undefined;
    expect((await w.run('true')).ended).toBe('exit');
    expect(w.host.started).toHaveLength(3);
    await w.session.close('end');
  });

  it('a container whose undo failed (our copy could not be put back) is replaced before the next command', async () => {
    const w = world();
    w.host.commands.set('spoil', (dir) => { fs.writeFileSync(path.join(dir, 'renders/draft.mp4'), 'spoiled'); return {}; });
    w.host.commands.set('cat renders/draft.mp4', (dir) => ({ stdout: fs.readFileSync(path.join(dir, 'renders/draft.mp4'), 'utf8') }));
    w.host.commands.set('true', () => ({}));
    expect((await w.run('true')).ended).toBe('exit');
    const first = w.host.started[0];
    w.host.failCopyIn = (c, names) => c === first && names.includes('renders/draft.mp4');
    const spoil = await w.run('spoil');
    expect(spoil.ended).toBe('exit');
    expect(spoil.notBroughtBack.map((x) => x.path)).toContain('renders/draft.mp4');
    const r = await w.run('cat renders/draft.mp4');
    expect(r.stdout).toBe('draft-1');
    expect(w.host.started).toHaveLength(2);
    expect(first.destroyed).toBe(true);
    await w.session.close('end');
  });
});

describe('fault 3 (low): a command\'s record is cut at a character boundary', () => {
  for (const ch of ['é', '€', '😀']) {
    for (let pad = 0; pad < Buffer.byteLength(ch); pad++) {
      it(`a ${Buffer.byteLength(ch)}-byte character starting at byte ${4096 - Buffer.byteLength(ch) + pad + 1}: at most 4096 bytes, a prefix of the command, no replacement character`, async () => {
        const w = world();
        const command = `${'#'.repeat(COMMAND_RECORD_MAX_BYTES - Buffer.byteLength(ch) + 1 + pad - 1)}${ch.repeat(3)} tail`;
        w.host.commands.set(command, () => ({}));
        await w.run(command);
        const rec = w.records[0].command;
        expect(Buffer.byteLength(rec)).toBeLessThanOrEqual(COMMAND_RECORD_MAX_BYTES);
        expect(Buffer.byteLength(rec)).toBeGreaterThan(COMMAND_RECORD_MAX_BYTES - 4);
        expect(command.startsWith(rec)).toBe(true);
        expect(rec).not.toContain('�');
        await w.session.close('end');
      });
    }
  }
  it('a command of at most 4096 bytes is recorded whole', async () => {
    const w = world();
    const command = `${'#'.repeat(4093)}€`;
    w.host.commands.set(command, () => ({}));
    await w.run(command);
    expect(w.records[0].command).toBe(command);
    await w.session.close('end');
  });
});

describe('mutation survivors of slice C', () => {
  it('S11: the container is destroyed at lib/host\'s lifetime limit, though the idle limit is longer; the next command starts another', async () => {
    const w = world({ cfg: { idleSeconds: 60 } });
    w.host.maxSeconds = 1;
    w.host.commands.set('true', () => ({}));
    expect((await w.run('true')).ended).toBe('exit');
    expect(w.session.running).toBe(true);
    await sleep(1400);
    expect(w.session.running).toBe(false);
    expect(w.host.started[0].destroyed).toBe(true);
    expect(w.logs.some((e) => e.event === 'command.container_lifetime')).toBe(true);
    const n = w.charges.length;
    await sleep(1200);
    expect(w.charges.length).toBe(n);   // the clock stopped with it
    expect((await w.run('true')).ended).toBe('exit');
    expect(w.host.started).toHaveLength(2);
    await w.session.close('end');
  }, 20_000);

  it('S25: a container that dies under a command is stopped: no more blocks, and the next command gets a new one', async () => {
    const w = world();
    w.host.commands.set('die', async (_dir, c) => { await c.destroy(); await sleep(50); return {}; });
    w.host.commands.set('true', () => ({}));
    const r = await w.run('die');
    expect(r.ended).toBe('error');
    expect(r.message).toMatch(/container ended/);
    expect(w.session.running).toBe(false);
    const n = w.charges.length;
    await sleep(2500);
    expect(w.charges.length).toBe(n);
    expect((await w.run('true')).ended).toBe('exit');
    expect(w.host.started).toHaveLength(2);
    await w.session.close('end');
  }, 20_000);

  it('S22: a command over COMMAND_MAX_BYTES is refused before anything starts or is charged; one of exactly that size runs', async () => {
    const w = world();
    const big = 'x'.repeat(COMMAND_MAX_BYTES + 1);
    const r = await w.run(big);
    expect(r.ended).toBe('error');
    expect(r.message).toMatch(new RegExp(`${COMMAND_MAX_BYTES + 1} bytes.*${COMMAND_MAX_BYTES}`));
    expect(w.host.starts).toHaveLength(0);
    expect(w.charges).toEqual([]);
    const exact = 'y'.repeat(COMMAND_MAX_BYTES);
    w.host.commands.set(exact, () => ({ stdout: 'ran' }));
    expect((await w.run(exact)).stdout).toBe('ran');
    await w.session.close('end');
  });

  it('C2: COMMAND_TIMEOUT_SECONDS of 0 is refused', () => {
    const env = { COMMAND_BLOCK_SECONDS: '10', COMMAND_USD_MICROS_PER_SECOND: '1', COMMAND_MAX_OUTPUT_BYTES: '4096', COMMAND_CONTAINER_IDLE_SECONDS: '60' };
    expect(() => readCommandConfig({ ...env, COMMAND_TIMEOUT_SECONDS: '0' })).toThrow(CommandConfigError);
    expect(() => readCommandConfig({ ...env, COMMAND_TIMEOUT_SECONDS: '0' })).toThrow(/COMMAND_TIMEOUT_SECONDS/);
    expect(readCommandConfig({ ...env, COMMAND_TIMEOUT_SECONDS: '1' }).timeoutSeconds).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The run_command tool's own checks (lib/runner/tools.ts), its handler called directly with a stand-in command session
// ---------------------------------------------------------------------------------------------------------------------

type Handler = (a: unknown, extra: unknown) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>;

function toolWorld(next: Partial<CommandRun>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cmd-tool-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'work'), { recursive: true });
  const commands: TurnCommands = {
    maxSeconds: 30,
    run: async () => ({ ended: 'exit', exitCode: 0, stdout: '', stderr: '', outputTruncated: false, durationMs: 5, costMicroCredits: 0, broughtBack: [], removed: [], notBroughtBack: [], ...next }),
  };
  const state: TurnState = newTurnState();
  const ctx: TurnContext = {
    projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, signal: new AbortController().signal,
    tools: { renderer: new StandInRenderer(0), voice: new StandInVoice(0), viewer: new StandInViewer(), balanceOf: async () => 100_000_000 },
    lowCreditsThresholdMicroCredits: 0, onSavePoint: async () => {}, onToolOutput: async () => {}, commands,
  };
  const server = turnServer(ctx, state);
  const reg = (server.instance as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools;
  const call = async (args: unknown) => {
    const r = await reg.run_command.handler(args, {});
    return { text: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), images: r.content.filter((b) => b.type === 'image').length, isError: r.isError === true };
  };
  return { ws, state, call };
}

describe('run_command\'s checks (mutants T1 to T6)', () => {
  it('T1: a command ended for lack of credits sets the turn\'s credit refusal (the turn pauses out_of_credits); a plain exit does not', async () => {
    const ok = toolWorld({});
    await ok.call({ command: 'true' });
    expect(ok.state.creditRefused).toBe(false);
    const t = toolWorld({ ended: 'credits', exitCode: null, message: 'the balance does not cover the next block' });
    const r = await t.call({ command: 'true' });
    expect(t.state.creditRefused).toBe(true);
    expect(r.text).toMatch(/Not finished: the balance does not cover/);
  });

  it('T6: `credits`, `stopped` and `error` replies are errors; `exit` and `timeout` are not', async () => {
    const flags: Record<string, boolean> = {};
    for (const ended of ['exit', 'timeout', 'credits', 'stopped', 'error'] as const) {
      flags[ended] = (await toolWorld({ ended, exitCode: ended === 'exit' ? 0 : null }).call({ command: 'true' })).isError;
    }
    expect(flags).toEqual({ exit: false, timeout: false, credits: true, stopped: true, error: true });
  });

  it('T2: a picture over MAX_SHOWN_IMAGE_BYTES is not shown, and the reply says why', async () => {
    const t = toolWorld({});
    const big = Buffer.alloc(MAX_SHOWN_IMAGE_BYTES + 1);
    TINY_PNG.copy(big);
    fs.writeFileSync(path.join(t.ws, 'work/big.png'), big);
    fs.writeFileSync(path.join(t.ws, 'work/ok.png'), TINY_PNG);
    const r = await t.call({ command: 'true', show_images: ['work/big.png', 'work/ok.png'] });
    expect(r.images).toBe(1);
    expect(r.text).toMatch(new RegExp(`work/big.png: ${MAX_SHOWN_IMAGE_BYTES + 1} bytes, more than`));
  });

  it('T3: a folder or a link named in show_images is not read ("no such file")', async () => {
    const t = toolWorld({});
    fs.mkdirSync(path.join(t.ws, 'work/dir.png'));
    fs.writeFileSync(path.join(t.ws, 'work/ok.png'), TINY_PNG);
    fs.symlinkSync(path.join(t.ws, 'work/ok.png'), path.join(t.ws, 'work/link.png'));
    const r = await t.call({ command: 'true', show_images: ['work/dir.png', 'work/link.png'] });
    expect(r.images).toBe(0);
    expect(r.text).toMatch(/work\/dir.png: no such file/);
    expect(r.text).toMatch(/work\/link.png: .*link/);
  });

  it('T4: a file that is not a PNG, JPEG, WebP or GIF picture is not shown', async () => {
    const t = toolWorld({});
    fs.writeFileSync(path.join(t.ws, 'work/fake.png'), 'not a picture at all');
    const r = await t.call({ command: 'true', show_images: ['work/fake.png'] });
    expect(r.images).toBe(0);
    expect(r.text).toMatch(/work\/fake.png: not a PNG, JPEG, WebP or GIF picture/);
  });

  it('T5: no picture is shown after a command that did not run to its end (error, credits, stopped); after a timeout it is', async () => {
    for (const ended of ['error', 'credits', 'stopped'] as const) {
      const t = toolWorld({ ended, exitCode: null });
      fs.writeFileSync(path.join(t.ws, 'work/ok.png'), TINY_PNG);
      expect((await t.call({ command: 'true', show_images: ['work/ok.png'] })).images).toBe(0);
    }
    const t = toolWorld({ ended: 'timeout', exitCode: null });
    fs.writeFileSync(path.join(t.ws, 'work/ok.png'), TINY_PNG);
    expect((await t.call({ command: 'true', show_images: ['work/ok.png'] })).images).toBe(1);
  });
});
