// REQ-TECH-79: commands run in one container per project turn, apart from everything of ours.
//
// RTM: "in the real container a command cannot reach the network or read a key; a command past its time limit leaves
// no process; two commands in one turn see the same files without a second copy-in; the container is gone after the
// turn and after the idle limit; each command's duration and ending are recorded".
//
// Against REAL Docker containers (lib/host's DockerHost, the worker image), through lib/commands' CommandSession, the
// object lib/projects' worker gives the agent's run_command. Blocks are charged to a counter here; the charge through
// lib/credits on Postgres is tests/req-prod-72.spec.ts's. Every container this file starts carries the prefix
// `vf-test-cmd-`; only those are ever removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DockerHost, type JobContainer, type StartOptions, type WorkerHost } from '../lib/host';
import { CommandSession, type CommandConfig } from '../lib/commands';
import type { BlockCharge } from '../lib/render/blocks';
import type { CommandRecord, CommandTurn } from '../lib/projects';
import { TEST_IMAGE, hostSkipReason, inspect, bridgeGateway } from './helpers/host-docker';

const PREFIX = 'vf-test-cmd-';
const skip = hostSkipReason();
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Test values only, none a product decision. */
const CFG: CommandConfig = { image: TEST_IMAGE, timeoutSeconds: 30, maxOutputBytes: 64 * 1024, idleSeconds: 120, blockSeconds: 2, usdMicrosPerSecond: 10, blockUsdMicros: 20 };
const PLANTED = `sk-ant-api03-${'Q'.repeat(40)}`;

function ours(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
}

const roots: string[] = [];
beforeAll(() => {
  // the command container's limits, through lib/host's per-stage variables (test values)
  Object.assign(process.env, { JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '1024', JOB_COMMAND_PIDS: '256', JOB_COMMAND_WORK_DISK_MB: '256', JOB_COMMAND_MAX_SECONDS: '900' });
  // a credential in the control plane's own environment: it must not reach a command
  process.env.TEST_PROVIDER_API_KEY = PLANTED;
});
afterAll(() => {
  delete process.env.TEST_PROVIDER_API_KEY;
  const left = ours();
  if (left.length) spawnSync('docker', ['rm', '-f', '-v', ...left]);
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

/** A DockerHost whose containers are watched: their names, and every copy-in. */
function watchedHost() {
  const docker = new DockerHost();
  const started: JobContainer[] = [];
  const startedAt: number[] = [];
  const copyIns: string[][] = [];
  const host: WorkerHost = {
    kind: 'watched',
    async start(o: StartOptions) {
      const c = await docker.start({ ...o, namePrefix: PREFIX });
      const copyIn = c.copyIn.bind(c);
      c.copyIn = async (files) => { copyIns.push([...files.keys()].sort()); return copyIn(files); };
      started.push(c);
      startedAt.push(Date.now());
      return c;
    },
  };
  return { host, started, startedAt, copyIns };
}

function world(cfg: Partial<CommandConfig> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-cmd-79-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(ws); fs.mkdirSync(scratch);
  const { host, started, startedAt, copyIns } = watchedHost();
  const records: CommandRecord[] = [];
  const blocks: { container: string; n: number; at: number }[] = [];
  const logs: Record<string, unknown>[] = [];
  const ac = new AbortController();
  const turn: CommandTurn = {
    projectId: 'p79', creatorId: 'c79', turnId: crypto.randomUUID(), workspaceDir: ws, scratchDir: scratch, signal: ac.signal,
    record: async (r) => { records.push(r); }, log: (e) => logs.push(e),
  };
  const chargeBlock = async (container: string, n: number): Promise<BlockCharge> => { blocks.push({ container, n, at: Date.now() }); return { ok: true, microCredits: 1000 }; };
  const session = new CommandSession({ host, turn, config: { ...CFG, ...cfg }, chargeBlock });
  const write = (rel: string, data: string | Buffer) => { const f = path.join(ws, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  const run = (command: string, timeoutSeconds?: number) => session.run({ command, timeoutSeconds, signal: ac.signal });
  return { ws, session, started, startedAt, copyIns, records, blocks, logs, ac, write, run };
}

describe.skipIf(!!skip)('REQ-TECH-79 the command container, for real', () => {
  it('cannot reach the network, holds no key, has no graphics card, and runs with lib/host\'s hardening', async () => {
    const w = world();
    w.write('film/film.js', 'export async function build() {}');
    const gw = bridgeGateway();
    const r = await w.run([
      'echo "ifaces:$(ls /sys/class/net | tr "\\n" " ")"',
      'node -e "require(\'dns\').lookup(\'example.com\', (e) => console.log(e ? \'dns:\' + e.code : \'dns:resolved\'))"',
      `node -e "for (const h of ['1.1.1.1', '${gw}', '169.254.169.254']) { const s = require('net').connect(80, h); s.on('connect', () => { console.log('net:' + h + ':connected'); s.destroy(); }); s.on('error', (e) => console.log('net:' + h + ':' + e.code)); setTimeout(() => process.exit(0), 3000).unref(); }"`,
      'echo "env:$(env | cut -d= -f1 | sort | tr "\\n" " ")"',
      `env | grep -c '${PLANTED.slice(0, 20)}' || true`,
      'echo "gpu:$(ls /dev | grep -c nvidia)"',
      'echo "user:$(id -u)"',
      'touch /app/x 2>/dev/null && echo root:writable || echo root:readonly',
    ].join('; '));
    expect(r.ended).toBe('exit');
    expect(r.stdout).toContain('ifaces:lo ');
    expect(r.stdout).toMatch(/dns:(EAI_AGAIN|ENOTFOUND)/);
    expect(r.stdout).not.toMatch(/connected/);
    expect(r.stdout.match(/net:[^:]+:(ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)/g)?.length).toBe(3);
    const envNames = r.stdout.match(/env:(.*)/)![1].trim().split(' ');
    for (const n of envNames) expect(n).not.toMatch(/KEY|SECRET|TOKEN|PASSWORD|DATABASE|AUTH|CREDENTIAL/i);
    expect(r.stdout).not.toContain(PLANTED);
    expect(r.stdout).toContain('gpu:0');
    expect(r.stdout).toContain('user:1001');
    expect(r.stdout).toContain('root:readonly');
    const info = inspect(w.started[0].name);
    expect(info.HostConfig.NetworkMode).toBe('none');
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.HostConfig.DeviceRequests ?? []).toEqual([]);
    expect(info.HostConfig.Memory).toBe(1024 * 1024 * 1024);
    expect(info.HostConfig.PidsLimit).toBe(256);
    expect(info.Config.Labels['viralfarm.stage']).toBe('command');
    expect(info.Config.Env.join(' ')).not.toContain(PLANTED);
    await w.session.close('test');
  });

  it('a command past its time limit leaves no process; nor does a command that left one in the background', async () => {
    const w = world();
    const t = await w.run('sleep 1001 & setsid sleep 1002 & (sleep 1003 &); nohup sleep 1004 >/dev/null 2>&1 & sleep 1005', 3);
    expect(t.ended).toBe('timeout');
    expect(t.exitCode).toBeNull();
    const ps = 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f" 2>/dev/null; echo; done | grep -c "slee[p] 10" || true';
    const control = await w.run(`sleep 1009 & ${ps}`);       // the check sees a live one
    expect(Number(control.stdout.trim())).toBeGreaterThanOrEqual(1);
    const after = await w.run(ps);
    expect(after.stdout.trim()).toBe('0');
    const bg = await w.run('(setsid sleep 2001 &) ; nohup sleep 2002 >/dev/null 2>&1 & echo started');
    expect(bg.ended).toBe('exit');
    expect(bg.stdout).toContain('started');
    const after2 = await w.run(ps.replace('slee[p] 10', 'slee[p] 200'));
    expect(after2.stdout.trim()).toBe('0');
    expect(w.started).toHaveLength(1);    // the same container throughout
    await w.session.close('test');
  });

  it('two commands see the same files without a second copy-in; a render made between them goes in alone', async () => {
    const w = world();
    w.write('film/film.js', 'film v1');
    w.write('voice/narration.wav', 'RIFF voice');
    w.write('renders/draft.mp4', 'draft one');
    const a = await w.run('mkdir -p work && echo hello > work/a.txt && sha256sum renders/draft.mp4 film/film.js');
    expect(a.stdout).toContain(sha('draft one'));
    expect(a.stdout).toContain(sha('film v1'));
    expect(a.broughtBack).toEqual(['work/a.txt']);
    expect(fs.readFileSync(path.join(w.ws, 'work/a.txt'), 'utf8')).toBe('hello\n');
    const b = await w.run('cat work/a.txt; ls film voice renders');
    expect(b.stdout).toContain('hello');
    expect(w.copyIns).toEqual([['film/film.js', 'renders/draft.mp4', 'voice/narration.wav']]);
    w.write('renders/draft.mp4', 'draft two');     // the render tool rendered again
    const c = await w.run('sha256sum renders/draft.mp4');
    expect(c.stdout).toContain(sha('draft two'));
    expect(w.copyIns.slice(1)).toEqual([['renders/draft.mp4']]);
    await w.session.close('test');
  });

  it('the container is gone after the turn, and after the idle limit; the next command starts a new one with the files', async () => {
    const w = world({ idleSeconds: 3 });
    w.write('film/film.js', 'film');
    await w.run('mkdir -p work && echo kept-for-the-turn > work/note.txt');
    const first = w.started[0].name;
    expect(inspect(first)).not.toBeNull();
    await sleep(6000);
    expect(inspect(first)).toBeNull();                       // idle: destroyed
    const r = await w.run('cat work/note.txt');
    expect(r.stdout).toContain('kept-for-the-turn');
    expect(w.started).toHaveLength(2);
    const second = w.started[1].name;
    expect(second).not.toBe(first);
    expect(w.copyIns[1]).toEqual(['film/film.js', 'work/note.txt']);
    await w.session.close('the turn ended');
    expect(inspect(second)).toBeNull();                      // the turn's end: destroyed
    expect(w.logs.filter((l) => l.event === 'command.container_idle')).toHaveLength(1);

    const x = world();                                       // a stop (or a lost lease): destroyed at once
    const p = x.run('sleep 60');
    while (!x.started.length) await sleep(100);
    await sleep(1500);
    x.ac.abort();
    expect((await p).ended).toBe('stopped');
    for (let i = 0; i < 50 && inspect(x.started[0].name); i++) await sleep(200);
    expect(inspect(x.started[0].name)).toBeNull();
  });

  it('each command\'s duration and ending are recorded', async () => {
    const w = world();
    await w.run('true');
    await w.run('exit 7');
    await w.run('sleep 30', 2);
    const r = w.records;
    expect(r.map((x) => [x.seq, x.command, x.ended, x.exitCode])).toEqual([[1, 'true', 'exit', 0], [2, 'exit 7', 'exit', 7], [3, 'sleep 30', 'timeout', null]]);
    expect(r[2].durationMs).toBeGreaterThanOrEqual(2000);
    for (const x of r) expect(x.container).toBe(w.started[0].jobId);
    await w.session.close('test');
  });

  it('the container is charged for its whole life, in blocks, each before it begins', async () => {
    const w = world({ blockSeconds: 2 });
    const t0 = Date.now();
    await w.run('true');
    await sleep(4500);
    await w.session.close('test');
    const life = (Date.now() - t0) / 1000;
    // Fix day 2 (docs/verification/day2-2026-12-05.md section 3, fault 1): the container is started first and block 1
    // charged once it runs, before any command (a container that cannot start costs nothing). Was: "block 1 before the
    // container started".
    expect(w.blocks[0].at).toBeGreaterThanOrEqual(w.startedAt[0]);
    expect(w.records[0].startedAt.getTime()).toBeLessThanOrEqual(w.blocks[0].at);
    expect(w.blocks.map((b) => b.n)).toEqual(Array.from({ length: w.blocks.length }, (_, i) => i + 1));
    // ceil(running time / block): the clock runs from the container's start to its destruction (a little less than `life`)
    expect(w.blocks.length).toBeGreaterThanOrEqual(Math.max(1, Math.floor(life / 2)));
    expect(w.blocks.length).toBeLessThanOrEqual(Math.ceil(life / 2));
    expect(w.blocks.length).toBeGreaterThanOrEqual(3);      // 4.5 s idle after a command: three 2 s blocks at least
    const ended = w.logs.find((l) => l.event === 'command.container_ended')!;
    expect(ended.blocks).toBe(w.blocks.length);
  });
});

describe.skipIf(!!skip)('REQ-TECH-79 / REQ-TECH-74 attacks: a command cannot make a file our side stores or delivers as the video', () => {
  it('overwriting renders/final.mp4, replacing it with a link, a hard link, a pipe, and a writer racing in the background', async () => {
    const w = world();
    const real = Buffer.from('the render tool\'s final: these bytes were reported by hash');
    w.write('renders/final.mp4', real);
    w.write('film/film.js', 'film');
    // a writer that keeps rewriting the final while our side reads it
    let reads = 0;
    let changedSeen = false;
    const poll = setInterval(() => {
      const b = fs.readFileSync(path.join(w.ws, 'renders/final.mp4'));
      reads += 1;
      if (!b.equals(real) || fs.lstatSync(path.join(w.ws, 'renders/final.mp4')).isSymbolicLink()) changedSeen = true;
    }, 20);
    const r = await w.run([
      'echo forged > renders/final.mp4',
      'mkdir -p work; ln renders/final.mp4 work/hard',
      'mkfifo work/pipe',
      '(while true; do echo racing > renders/final.mp4; done) & sleep 2',
      'rm -f renders/final.mp4; ln -s /etc/passwd renders/final.mp4',
      'ln -s / work/root',
      'echo done',
    ].join('; '));
    clearInterval(poll);
    expect(r.ended).toBe('exit');
    expect(r.stdout).toContain('done');
    expect(reads).toBeGreaterThan(10);
    expect(changedSeen).toBe(false);
    const ours = path.join(w.ws, 'renders/final.mp4');
    expect(fs.lstatSync(ours).isFile()).toBe(true);
    expect(fs.readFileSync(ours).equals(real)).toBe(true);
    const notBack = r.notBroughtBack.map((x) => x.path);
    expect(notBack).toContain('renders/final.mp4');
    expect(notBack).toEqual(expect.arrayContaining(['work/pipe', 'work/root']));
    // the hard link came back as a plain copy in work/ (working material, never kept); no link reached our side
    for (const p of r.broughtBack) expect(fs.lstatSync(path.join(w.ws, p)).isFile()).toBe(true);
    expect(fs.existsSync(path.join(w.ws, 'work/root'))).toBe(false);
    // and inside the container the real final is back, the writer dead
    const c = await w.run('sha256sum renders/final.mp4; test -L renders/final.mp4 && echo LINK || echo FILE');
    expect(c.stdout).toContain(sha(real));
    expect(c.stdout).toContain('FILE');
    await w.session.close('test');
  });
});

if (skip) describe('REQ-TECH-79', () => { it.skip(skip, () => {}); });
