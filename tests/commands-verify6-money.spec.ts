// Verifier, day 2 (docs/verification/day2-2026-12-05.md, slice C): the command tool's money and records (eaf5d2a), on
// lib/commands' own stand-in host (tests/helpers/commands-fakes.ts: a folder per "container", commands are functions),
// so the clock and the charges can be held exactly. What needs a real container is commands-verify6-container.
//
// "FAULT (severity) ..." fails now; "RISK ..." passes; a plain title is an attack that held.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { CommandSession, COMMAND_RECORD_MAX_BYTES, commandSessionsFromEnv, type CommandConfig } from '../lib/commands';
import type { BlockCharge } from '../lib/render/blocks';
import type { CommandRecord } from '../lib/projects';
import { FolderHost } from './helpers/commands-fakes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const hosts: FolderHost[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); for (const h of hosts) h.cleanup(); });

/** Test values only. */
const CFG: CommandConfig = { image: 'fake', timeoutSeconds: 30, maxOutputBytes: 1000, idleSeconds: 60, blockSeconds: 1, usdMicrosPerSecond: 10, blockUsdMicros: 10 };

function world(chargeBlock: (container: string, n: number) => Promise<BlockCharge>, cfg: Partial<CommandConfig> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v6c-money-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(path.join(ws, 'film'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'x');
  fs.mkdirSync(scratch);
  const host = new FolderHost();
  hosts.push(host);
  const records: CommandRecord[] = [];
  const ac = new AbortController();
  const session = new CommandSession({
    host, config: { ...CFG, ...cfg }, chargeBlock,
    turn: { projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: scratch, signal: ac.signal, record: async (r) => { records.push(r); } },
  });
  return { host, session, records, run: (command: string) => session.run({ command, signal: ac.signal }) };
}

describe('commands, verify 6: money and records', () => {
  it('FAULT (low): a command whose 4096th byte falls inside a character is recorded with more than 4096 bytes, which project_commands refuses (the record is lost)', async () => {
    const w = world(async () => ({ ok: true, microCredits: 1 }));
    // 4095 ASCII bytes, then a three-byte character: the cut at 4096 bytes splits it
    const command = `${'#'.repeat(4095)}€ and more`;
    const r = await w.run(command);
    expect(r.ended).toBe('exit');
    expect(w.records).toHaveLength(1);
    // supabase/migrations/20261205010000_project_commands.sql: check (octet_length(command) <= 4096). lib/projects'
    // worker writes this record as is; a refused insert is only logged ("command.record_failed").
    // measured 2026-12-05: 4098 bytes (the split character's first byte became U+FFFD, three bytes)
    expect(Buffer.byteLength(w.records[0].command)).toBeLessThanOrEqual(COMMAND_RECORD_MAX_BYTES);
    await w.session.close('end');
  });

  // Was: "FAULT (low): a block whose charge is slow, then refused, leaves the container running unpaid for the whole wait
  // (the render tool now bounds this; the command clock does not)". Rewritten by the web-and-fixes Verifier
  // (docs/verification/web-and-fixes-2026-12-05.md): e07c0b8 bounds it. The old test asked for `credits`, but its
  // session is built without a balance check (`canCover`), so nothing can know the slow charge will be refused; the
  // container is stopped half a block (here 500 ms) after the charge was made and the command ends `error`, saying the
  // charge was not confirmed in time. The bound the old test asked for (under one block and a second) is what holds.
  // With the balance check, as lib/commands' production factory wires it, the command ends `credits` within the grace.
  it('a block whose charge is slow, then refused: the container is stopped within half a block (no balance check: `error`, "not confirmed in time"; with it: `credits`)', async () => {
    let refusedAt = 0;
    const w = world(async (_c, n) => {
      if (n === 1) return { ok: true, microCredits: 1 };
      await sleep(4000);    // a lock held, a slow database
      refusedAt = Date.now();
      return { ok: false, message: 'the balance does not cover the next block' };
    });
    w.host.commands.set('long', () => sleep(20_000).then(() => ({ stdout: 'done' })));
    const t0 = Date.now();
    const r = await w.run('long');
    const ranMs = Date.now() - t0;
    console.log(`paid: 1 block of 1 s; the container ran ${ranMs} ms (charge answered after ${refusedAt ? refusedAt - t0 : 'not yet'} ms)`);
    expect(r.ended).toBe('error');
    expect((r as { message?: string }).message ?? JSON.stringify(r)).toMatch(/not confirmed in time/);
    expect(ranMs).toBeLessThan(2000);
    await w.session.close('end');

    // the same with the balance check saying no, as the production factory wires it
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v7b2-money-'));
    roots.push(root);
    const ws = path.join(root, 'ws'); fs.mkdirSync(path.join(ws, 'film'), { recursive: true }); fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'x');
    fs.mkdirSync(path.join(root, 'scratch'));
    const host = new FolderHost(); hosts.push(host);
    host.commands.set('long', () => sleep(20_000).then(() => ({ stdout: 'done' })));
    const ac = new AbortController();
    const s2 = new CommandSession({
      host, config: CFG, canCover: async () => false,
      chargeBlock: async (_c, n) => { if (n === 1) return { ok: true, microCredits: 1 }; await sleep(4000); return { ok: false, message: 'no' }; },
      turn: { projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: path.join(root, 'scratch'), signal: ac.signal, record: async () => {} },
    });
    const t1 = Date.now();
    const r2 = await s2.run({ command: 'long', signal: ac.signal });
    expect(r2.ended).toBe('credits');
    expect(Date.now() - t1).toBeLessThan(2000);
    await s2.close('end');
  }, 30_000);

  it('RISK: a block whose charge is slow and then WRITTEN after the container was stopped for it: the creator pays a block in which nothing ran (the README says so: at most one block)', async () => {
    let written = 0;
    const w = world(async (_c, n) => {
      if (n === 1) return { ok: true, microCredits: 1 };
      await sleep(3000);
      written += 1;
      return { ok: true, microCredits: 1 };
    });
    w.host.commands.set('long', () => sleep(20_000).then(() => ({ stdout: 'done' })));
    const r = await w.run('long');
    expect(r.ended).toBe('error');
    await sleep(3500);
    expect(written).toBe(1);                         // block 2 written, though the container was gone before it began
    expect(w.session.chargedMicroCredits).toBe(2);  // both blocks counted against the creator
    await w.session.close('end');
  }, 30_000);

  it('RISK: blocks are charged while the agent thinks, until the idle limit (REQ-TECH-80: the container\'s whole life), and the last ones are in no reply', async () => {
    const charges: number[] = [];
    const w = world(async (_c, n) => { charges.push(n); return { ok: true, microCredits: 1_000_000 }; }, { idleSeconds: 2 });
    w.host.commands.set('quick', () => ({ stdout: 'ok' }));
    const r = await w.run('quick');
    expect(r.costMicroCredits).toBe(1_000_000);
    await sleep(3500);
    expect(w.session.running).toBe(false);
    expect(charges.length).toBeGreaterThanOrEqual(3);    // about 2 s idle + the command: 3 blocks of 1 s
    expect(w.session.chargedMicroCredits).toBe(charges.length * 1_000_000);
    await w.session.close('end');
  }, 30_000);

  it('the tool is off unless AGENT_COMMANDS is exactly 1 (spaces aside)', () => {
    const fake = { query: async () => ({ rows: [] }) } as never;
    for (const v of [undefined, '', '0', 'true', 'yes', 'on', '01', '1.0', 'I']) expect(commandSessionsFromEnv({ db: fake, env: { AGENT_COMMANDS: v } })).toBeNull();
    expect(() => commandSessionsFromEnv({ db: fake, env: { AGENT_COMMANDS: '1' } })).toThrow(/COMMAND_BLOCK_SECONDS is not set/);
  });
});
