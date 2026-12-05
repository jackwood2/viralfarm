// Verifier, day 2 (docs/verification/day2-2026-12-05.md, slice C): the command tool (eaf5d2a) attacked in REAL Docker
// containers (lib/host's DockerHost, the worker image), through lib/commands' CommandSession, the object lib/projects'
// worker hands the agent's run_command. Every command here is treated as hostile.
//
// "FAULT (severity) ..." fails now; "RISK ..." passes and states a weakness; a plain title is an attack that held.
// Every container this file starts carries the prefix `vf-v6c-cmd-`; only those are removed. Run alone (Docker).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DockerHost, type JobContainer, type WorkerHost } from '../lib/host';
import { CommandSession, type CommandConfig } from '../lib/commands';
import type { CommandRecord } from '../lib/projects';
import { TEST_IMAGE, hostSkipReason } from './helpers/host-docker';

const PREFIX = 'vf-v6c-cmd-';
const ROOT = path.resolve(__dirname, '..');
const skip = hostSkipReason();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

/** Test values only, none a product decision. */
const CFG: CommandConfig = { image: TEST_IMAGE, timeoutSeconds: 20, maxOutputBytes: 8192, idleSeconds: 300, blockSeconds: 5, usdMicrosPerSecond: 1, blockUsdMicros: 5 };
const LIMITS = { JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '512', JOB_COMMAND_PIDS: '128', JOB_COMMAND_WORK_DISK_MB: '64', JOB_COMMAND_TMP_DISK_MB: '64', JOB_COMMAND_SHM_MB: '64', JOB_COMMAND_MAX_SECONDS: '600' };
const LAYOUT: Record<string, string> = {
  'film/film.js': 'export async function build(E) { /* v1 */ }',
  'voice/narration.wav': 'RIFF-voice-of-ours',
  'renders/draft.mp4': 'mp4-draft-of-ours',
  'references/r1.png': 'png-reference-of-ours',
  'frames/mark-0.png': 'png-mark-of-ours',
};

function ours(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
}

const roots: string[] = [];
const sessions: CommandSession[] = [];
beforeAll(() => { Object.assign(process.env, LIMITS); });
afterAll(async () => {
  for (const s of sessions) await s.close('test end');
  const left = ours();
  if (left.length) spawnSync('docker', ['rm', '-f', '-v', ...left]);
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function world(cfg: Partial<CommandConfig> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v6c-'));
  roots.push(root);
  const ws = path.join(root, 'ws');
  const scratch = path.join(root, 'scratch');
  for (const [p, b] of Object.entries(LAYOUT)) { fs.mkdirSync(path.dirname(path.join(ws, p)), { recursive: true }); fs.writeFileSync(path.join(ws, p), b); }
  fs.mkdirSync(scratch);
  const started: JobContainer[] = [];
  const d = new DockerHost();
  const host: WorkerHost = { kind: 'v6c', start: async (o) => { const c = await d.start({ ...o, namePrefix: PREFIX }); started.push(c); return c; } };
  const charges: { container: string; n: number }[] = [];
  const records: CommandRecord[] = [];
  const ac = new AbortController();
  const session = new CommandSession({
    host, config: { ...CFG, ...cfg },
    chargeBlock: async (container, n) => { charges.push({ container, n }); return { ok: true, microCredits: 1000 }; },
    turn: { projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: scratch, signal: ac.signal, record: async (r) => { records.push(r); } },
  });
  sessions.push(session);
  const run = (command: string, timeoutSeconds?: number) => session.run({ command, timeoutSeconds, signal: ac.signal });
  /** Every entry of the project folder on our side, with its kind. */
  const walk = (dir = ws, out: [string, string][] = []): [string, string][] => {
    for (const e of fs.readdirSync(dir)) {
      const a = path.join(dir, e);
      const st = fs.lstatSync(a);
      out.push([path.relative(ws, a), st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other']);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(a, out);
    }
    return out;
  };
  const read = (rel: string) => fs.readFileSync(path.join(ws, rel), 'utf8');
  return { ws, session, run, walk, read, started, charges, records, ac };
}

describe.skipIf(!!skip)('commands, verify 6: the command container attacked for real', () => {
  it('links, hard links, pipes, sockets and devices made by a command never reach our side; a hard link to a render changes nothing of ours', async () => {
    const w = world();
    const r = await w.run([
      'mkdir -p work/d', 'ln -s / work/root', 'ln -s ../.. work/up', 'ln -s /proc/self/environ work/d/env',
      'ln renders/draft.mp4 work/hard', 'echo X >> work/hard', 'mkfifo work/fifo',
      `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.bind('work/sock')"`, 'mknod work/dev c 1 3 2>/dev/null', 'echo done',
    ].join('; '));
    expect(r.ended).toBe('exit');
    expect(r.broughtBack).toEqual(['work/hard']);
    const kinds = w.walk();
    expect(kinds.filter(([, k]) => k !== 'file' && k !== 'dir')).toEqual([]);
    expect(w.read('work/hard')).toBe('mp4-draft-of-oursX\n');
    expect(w.read('renders/draft.mp4')).toBe(LAYOUT['renders/draft.mp4']);
    const names = r.notBroughtBack.map((x) => x.path).sort();
    expect(names).toEqual(expect.arrayContaining(['work/d/env', 'work/fifo', 'work/root', 'work/sock', 'work/up', 'renders/draft.mp4']));
    // in the container, our render is put back
    const again = await w.run('cat renders/draft.mp4');
    expect(again.stdout).toBe(LAYOUT['renders/draft.mp4']);
  }, 120_000);

  it('changes inside film/, voice/, renders/, references/ and frames/ are never brought back and are undone in the container; a file outside them is', async () => {
    const w = world();
    const r = await w.run([
      'echo tampered > voice/narration.wav', 'rm references/r1.png', 'echo new > frames/new.png', 'echo forged > renders/final.mp4',
      'echo "// planted" >> film/film.js', 'mkdir -p film/sub && echo x > film/sub/extra.js', 'mkdir -p work && echo ok > work/ok',
    ].join('; '));
    expect(r.ended).toBe('exit');
    expect(r.broughtBack).toEqual(['work/ok']);
    for (const [p, b] of Object.entries(LAYOUT)) expect(w.read(p)).toBe(b);
    const files = w.walk().filter(([, k]) => k === 'file').map(([p]) => p).sort();
    expect(files).toEqual([...Object.keys(LAYOUT), 'work/ok'].sort());
    const look = await w.run('cat voice/narration.wav; echo; ls references frames renders film; ls film/sub 2>&1; cat film/film.js');
    expect(look.stdout).toContain(LAYOUT['voice/narration.wav']);
    expect(look.stdout).toContain('r1.png');
    expect(look.stdout).not.toContain('new.png');
    expect(look.stdout).not.toContain('final.mp4');
    expect(look.stdout).not.toContain('extra.js');
    expect(look.stdout).not.toContain('planted');
  }, 120_000);

  it('names with a line break, a leading dash, combining and right-to-left marks, 250 bytes, and folders that look like film/ come back as working material, never into film/', async () => {
    const w = world();
    const r = await w.run([
      'mkdir -p work', `touch "work/a\nb" "work/-rf" "work/$(printf 'e\\xcc\\x81')" "work/$(printf '\\xc3\\xa9')" "work/$(printf '\\xe2\\x80\\xae')gpj.exe" "work/$(head -c 250 /dev/zero | tr '\\0' x)"`,
      `mkdir -p Film "film " "$(printf 'film\\xe2\\x80\\x8b')" ./film/../Film2`, 'echo a > Film/x.js', 'echo b > "film /x.js"', `echo c > "$(printf 'film\\xe2\\x80\\x8b')/x.js"`,
    ].join('; '));
    expect(r.ended).toBe('exit');
    expect(r.broughtBack).toEqual(expect.arrayContaining(['work/a\nb', 'work/-rf', 'work/é', 'work/é', 'work/‮gpj.exe', `work/${'x'.repeat(250)}`, 'Film/x.js', 'film /x.js', 'film​/x.js']));
    expect(fs.readdirSync(path.join(w.ws, 'film'))).toEqual(['film.js']);
    expect(w.read('film/film.js')).toBe(LAYOUT['film/film.js']);
  }, 120_000);

  it('RISK: a name that is not UTF-8 is brought back under another name (each byte replaced by U+FFFD)', async () => {
    const w = world();
    const r = await w.run(`mkdir -p work; touch "work/$(printf '\\xff\\xfe')"`);
    expect(r.broughtBack).toEqual(['work/��']);
    expect(fs.existsSync(path.join(w.ws, 'work', '��'))).toBe(true);
  }, 120_000);

  it('no process outlives its command: setsid, nohup, double fork, a busy loop; nor when the command made the work folder unreadable', async () => {
    const w = world();
    const first = await w.run(`(setsid nohup sleep 1000 >/dev/null 2>&1 &); (sh -c 'sleep 1000 &' &); nohup sh -c 'while :; do :; done' >/dev/null 2>&1 & disown; echo started`);
    expect(first.stdout).toContain('started');
    const ps = await w.run('ps -eo user=,args=');
    const jobs = ps.stdout.split('\n').filter((l) => l.startsWith('pwuser') && !l.includes('ps -eo'));
    expect(jobs).toEqual([]);
    // the work folder made unreadable, a writer left behind: the writer is still killed, and the folder can be restored
    const locked = await w.run(`(setsid sh -c 'sleep 1; while :; do date >> /tmp/alive; sleep 0.2; done' >/dev/null 2>&1 &); chmod 0 .; echo bye`);
    expect(locked.notBroughtBack[0]?.why).toMatch(/nothing the command wrote was brought back/);
    await sleep(2500);
    const after = await w.run('chmod 700 /app/job; ls /tmp/alive 2>&1; ps -eo user=,args=');
    expect(after.stdout).toMatch(/No such file/);
    expect(after.stdout.split('\n').filter((l) => l.startsWith('pwuser') && !l.includes('ps -eo'))).toEqual([]);
  }, 120_000);

  it('FAULT (low): a command that makes film/ or renders/ read-only makes every later command fail "as ViralFarm\'s fault" while the container stays alive and charged', async () => {
    const w = world();
    const r = await w.run('chmod 0500 renders film; echo ok');
    expect(r.ended).toBe('exit');
    // our own tools change files meanwhile (a render, a write_file), as in any turn
    fs.writeFileSync(path.join(w.ws, 'renders/draft.mp4'), 'mp4-draft-2');
    fs.writeFileSync(path.join(w.ws, 'film/film.js'), 'export async function build(E) { /* v2 */ }');
    const next = await w.run('cat renders/draft.mp4');
    const third = await w.run('echo third');
    // measured 2026-12-05: both `error`, "the command could not be run (ViralFarm's fault): [copy-in-failed] ...
    // Cannot open: File exists"; no command can run to undo it; the container lives on until the idle limit
    expect(w.session.running).toBe(true);
    expect([next.ended, third.ended, next.message ?? '']).toEqual(['exit', 'exit', '']);
    expect(next.stdout).toBe('mp4-draft-2');
  }, 120_000);

  it('RISK: an output flood runs to the time limit (it is cut, not stopped) and costs the control plane about a processor for that time', async () => {
    const w = world({ timeoutSeconds: 6, maxOutputBytes: 4096 });
    await w.run('true');   // the container is up
    let lag = 0;
    let last = performance.now();
    const tick = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 50); last = now; }, 50);
    const cpu0 = process.cpuUsage();
    const t0 = Date.now();
    const r = await w.run('yes');
    const wall = Date.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    clearInterval(tick);
    console.log(`flood: wall ${wall} ms, control-plane CPU ${Math.round((cpu.user + cpu.system) / 1000)} ms, worst event-loop lag ${Math.round(lag)} ms`);
    expect(r.ended).toBe('timeout');
    expect(r.outputTruncated).toBe(true);
    expect(Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr)).toBeLessThanOrEqual(4096);
    expect(wall).toBeGreaterThanOrEqual(6000);
    const err = await w.run('head -c 300M /dev/zero >&2; echo out');
    expect(err.ended).toBe('exit');
    expect(err.stdout).toBe('out\n');
    expect(Buffer.byteLength(err.stderr)).toBeLessThanOrEqual(4096);
  }, 120_000);

  it('a fork bomb, a full work folder, full /tmp and /dev/shm and memory past the limit stay inside the container; the next command works', async () => {
    const w = world({ timeoutSeconds: 15 });
    const mem0 = Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))![1]);
    const bomb = await w.run(':(){ :|:& };:');
    expect(['exit', 'timeout']).toContain(bomb.ended);
    const alive = await w.run('echo alive; ps -eo user=,args=');
    expect(alive.stdout).toContain('alive');
    expect(alive.stdout.split('\n').filter((l) => l.startsWith('pwuser') && !l.includes('ps -eo'))).toEqual([]);
    const disk = await w.run('mkdir -p work; dd if=/dev/zero of=work/fill bs=1M count=500 2>&1 | tail -1');
    expect(disk.stdout).toMatch(/No space left|copied/);
    const brought = fs.statSync(path.join(w.ws, 'work/fill')).size;
    expect(brought).toBeLessThanOrEqual(64 * 1024 * 1024);
    const mem = await w.run('dd if=/dev/zero of=/tmp/f bs=1M count=500 2>/dev/null; dd if=/dev/zero of=/dev/shm/f bs=1M count=500 2>/dev/null; python3 -c "x=bytearray(600*1024*1024)"; echo rc=$?');
    expect(mem.stdout).toContain('rc=137');
    const mem1 = Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))![1]);
    expect((mem0 - mem1) / 1024).toBeLessThan(1500);   // the host lost no more than the container's own limit and our copies
    const next = await w.run('rm -f work/fill /tmp/f /dev/shm/f; echo ok');
    expect(next.stdout).toBe('ok\n');
    expect(next.removed).toEqual(['work/fill']);
    expect(fs.existsSync(path.join(w.ws, 'work/fill'))).toBe(false);
  }, 180_000);

  it('RISK: a large work folder slows every later command: it is streamed out whole after each one', async () => {
    const w = world();
    const t0 = Date.now();
    await w.run('true');
    const empty = Date.now() - t0;
    const make = await w.run(`mkdir -p work/many && cd work/many && seq 1 20000 | xargs touch && cd /app/job && mkdir -p "work/$(printf 'd/%.0s' $(seq 1 300))" && echo deep > "work/$(printf 'd/%.0s' $(seq 1 300))f"`, 20);
    expect(make.ended).toBe('exit');
    expect(make.broughtBack.length).toBe(20001);
    const t1 = Date.now();
    const plain = await w.run('true');
    const full = Date.now() - t1;
    console.log(`a command with an empty work folder: ${empty} ms (container start included); with 20,001 files: ${full} ms`);
    expect(plain.ended).toBe('exit');
    expect(plain.broughtBack).toEqual([]);
  }, 180_000);

  it('FAULT (medium): a container that cannot be started (ViralFarm\'s image missing) charges a block for every command the agent tries', async () => {
    const w = world({ image: 'viralfarm-worker:v6c-no-such-image' });
    const a = await w.run('echo one');
    const b = await w.run('echo two');
    const c = await w.run('echo three');
    expect([a.ended, b.ended, c.ended]).toEqual(['error', 'error', 'error']);
    expect(a.message).toMatch(/could not be started \(ViralFarm's fault\)/);
    expect(w.started).toEqual([]);
    // measured 2026-12-05: 3 blocks charged (one per try), none of them for a container that ever ran
    expect(w.charges).toEqual([]);
  }, 120_000);

  it('a killed worker does not leave its command container running (the lease ends it)', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'commands-verify6-child.ts'), `${PREFIX}orphan-`, TEST_IMAGE], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...LIMITS } });
    let out = '';
    const name = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no container within 60 s: ${out}`)), 60_000);
      child.stdout.on('data', (b: Buffer) => { out += b.toString(); const m = /BOX (\S+)/.exec(out); if (m) { clearTimeout(t); resolve(m[1]); } });
      child.stderr.on('data', (b: Buffer) => { out += b.toString(); });
    });
    await sleep(3000);   // the command `sleep 600` is running in it
    expect(spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', name], { encoding: 'utf8' }).stdout.trim()).toBe('true');
    child.kill('SIGKILL');
    const t0 = Date.now();
    let gone = false;
    while (Date.now() - t0 < 20_000) {
      if (spawnSync('docker', ['inspect', name], { encoding: 'utf8' }).status !== 0) { gone = true; break; }
      await sleep(250);
    }
    console.log(`command container after the worker was killed: ${gone ? `gone in ${Date.now() - t0} ms` : 'still there after 20 s'}`);
    expect(gone).toBe(true);
  }, 120_000);

  it('the end: no container of this file is left', async () => {
    for (const s of sessions) await s.close('test end');
    await sleep(500);
    expect(ours()).toEqual([]);
    void sha;
  }, 120_000);
});

if (skip) describe('commands verify 6 (container)', () => { it.skip(skip, () => {}); });
