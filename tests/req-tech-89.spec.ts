// REQ-TECH-89: containers behind one interface, on local Docker and on the machine provider (Modal Sandboxes), with
// each implementation's guarantees stated and tested; at most RENDER_MAX_CONCURRENT render containers at once.
// RTM: the same suite passes on local Docker and on the provider; each implementation's stated guarantees are tested;
// one render more than the limit waits and then runs.
//
// Three parts:
//   1. Offline, always: the Modal adapter's own logic (lib/host/modal.ts) against a local stand-in for Modal's API
//      (tests/helpers/modal-standin.ts): what it asks Modal for, the privilege drop and in-box limits on every command,
//      the time limit killing every process of the job, files through the strict tar reader, a Sandbox that ends on its
//      own (host-caused or the job's), the lease and the sweep, retries, the usage record, the render limit.
//   2. Live, only with JOB_HOST_TESTS=modal (and Modal's token and MODAL_IMAGE_ID): what only a real Sandbox can show:
//      the drop and the in-box limits under gVisor, the lease ending a Sandbox whose owner stopped renewing it, the sweep
//      ending a killed owner's Sandbox, Modal's termination reason and per-Sandbox cost. Skipped otherwise, saying why.
//   3. The same host suites as on Docker (tests/req-tech-41, 42, 43, tests/host-verify-attacks) run on Modal with
//      JOB_HOST_TESTS=modal through tests/helpers/host-docker.ts; which pass there and why the others do not is in
//      lib/host/README.md ("Docker / Modal").
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  DockerHost, HostError, ModalHost, hostFromEnv, setupScript, hostKind, transient, machineTag, modalOwner, modalOwnerGone, leaseCommand, hostCausedReason, packTar,
  type ContainerUsage, type JobContainer, type ModalJobContainer,
} from '../lib/host';
import { RenderSlots } from '../lib/render/slots';
import { ModalStandIn, unavailable, type FakeSandbox } from './helpers/modal-standin';

const ROOT = path.resolve(__dirname, '..');
const CPU = 'im-StandInCpu0000000000';
const GPU = 'im-StandInGpu0000000000';
const ENV = { MODAL_IMAGE_ID: CPU, MODAL_GPU_IMAGE_ID: GPU, MODAL_LEASE_SECONDS: '40' };

function setup(extra: Record<string, string> = {}) {
  const api = new ModalStandIn();
  const usage: ContainerUsage[] = [];
  const host = new ModalHost({ api, env: { ...ENV, ...extra }, onUsage: (u) => usage.push(u) });
  return { api, host, usage };
}
const sbOf = (api: ModalStandIn, c: JobContainer) => api.sandboxes.find((s) => s.id === (c as ModalJobContainer).sandboxId)!;
const files = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]));
const err = async (p: Promise<unknown>) => p.then(() => null, (e) => e as HostError);

describe('REQ-TECH-89 offline: the Modal adapter against a stand-in for Modal\'s API', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('JOB_HOST selects the host: Docker by default and by name, Modal by name, anything else refused; Modal\'s package is loaded only at a Modal start', () => {
    expect(hostKind({})).toBe('docker');
    expect(hostFromEnv({})).toBeInstanceOf(DockerHost);
    expect(hostFromEnv({ JOB_HOST: 'docker' })).toBeInstanceOf(DockerHost);
    expect(hostFromEnv({ JOB_HOST: 'modal' })).toBeInstanceOf(ModalHost);
    expect(() => hostFromEnv({ JOB_HOST: 'aws' })).toThrow(/JOB_HOST must be docker/);
    // made with no Modal setting and no token: nothing is read or loaded until a container is started
    expect(() => new ModalHost({ env: {} })).not.toThrow();
    // static check of the lazy load: no module of lib/host imports `modal` at load time, only modal.ts dynamically
    for (const f of fs.readdirSync(path.join(ROOT, 'lib/host')).filter((x) => x.endsWith('.ts'))) {
      const src = fs.readFileSync(path.join(ROOT, 'lib/host', f), 'utf8');
      expect(src, f).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s+['"]modal['"]/m);
      expect(src, f).not.toMatch(/require\(['"]modal['"]\)/);
    }
    expect(fs.readFileSync(path.join(ROOT, 'lib/host/modal.ts'), 'utf8')).toMatch(/await import\('modal'\)/);
  });

  it('a container is one Sandbox from the pinned image of its kind: request = limit, no network, a hard lifetime, HOME and only the variables passed, the lease as its main process, tagged, nothing personal', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'job_1', stage: 'command', env: { JOB_STAGE: 'x' }, limits: { cpus: 1.5, memoryMb: 2048, maxSeconds: 900 }, image: 'viralfarm-worker:test', namePrefix: 'vf-cmd-' });
    const s = api.sandboxes[0].spec;
    expect(s).toMatchObject({ imageId: CPU, cpu: 1.5, memoryMiB: 2048, timeoutMs: 900_000, blockNetwork: true, env: { HOME: '/tmp', JOB_STAGE: 'x' } });
    expect(s.gpu).toBeUndefined();
    expect(s.command.join(' ')).toMatch(/-gt 40\b/);                          // the lease: MODAL_LEASE_SECONDS
    expect(s.tags).toMatchObject({ vf_role: 'job-container', vf_job: 'job_1', vf_stage: 'command', vf_name: c.name, vf_prefix: 'vf-cmd-' });
    expect(s.tags.vf_owner).toMatch(/^[0-9a-f]{16}\.\d+\.\d+$/);
    expect(s.tags.vf_owner).toBe(modalOwner());
    // nothing about this machine or its user goes to Modal: not the host name, not the home folder, not the user
    const sent = JSON.stringify(s);
    for (const x of [os.hostname(), os.homedir(), os.userInfo().username]) expect(sent).not.toContain(x);
    expect(c.name).toMatch(/^vf-cmd-job_1-[0-9a-f]{8}$/);
    expect(c.workDir).toBe('/app/job');
    expect(api.sandboxes[0].execs[0].cmd).toEqual(['sh', '-c', setupScript('1001', '1001', '/app/job')]);
    expect(setupScript('1001', '1001', '/app/job')).toMatch(/^install -d -o 1001 -g 1001 -m 0700 \/app\/job && \{ find .* -user 1001 .*chown -hR 0:0 .*-perm -0002 .*chmod o-w/);   // the work folder, made by root
    expect(api.sandboxes[0].execs[0].uid).toBe(0);
    // with the card: the GPU image and MODAL_GPU's card (T4); the device index is meaningless on Modal (one card each)
    const g = await host.start({ jobId: 'r', stage: 'render', gpu: { devices: 'all' }, image: 'viralfarm-worker:gpu-test' });
    expect(api.sandboxes[1].spec).toMatchObject({ imageId: GPU, gpu: 'T4' });
    // a Modal image id given as such is used as given
    await host.start({ jobId: 'k', image: 'im-StandInGpu0000000000' });
    expect(api.sandboxes[2].spec.imageId).toBe(GPU);
    expect(api.sandboxes[2].spec.gpu).toBeUndefined();
    await Promise.all([c.destroy(), g.destroy()]);
  });

  it('refused before anything is created: an allow-list, a credential, a bad limit, no pinned image, an unknown image', async () => {
    const { api, host } = setup();
    const cases: [string, Promise<unknown>, string][] = [
      ['allow-list', host.start({ jobId: 'a', allowList: ['api.anthropic.com'] }), 'allow-list-unsupported'],
      ['key by name', host.start({ jobId: 'a', env: { OPENAI_API_KEY: 'x' } }), 'secret-refused'],
      ['key by shape', host.start({ jobId: 'a', env: { NOTE: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' } }), 'secret-refused'],
      ['HOME', host.start({ jobId: 'a', env: { HOME: '/root' } }), 'bad-input'],
      ['tiny cpu', host.start({ jobId: 'a', limits: { cpus: 0.1 } }), 'bad-input'],
      ['over a day', host.start({ jobId: 'a', limits: { maxSeconds: 90_000 } }), 'bad-input'],
      ['under 10 s (Modal refuses it)', host.start({ jobId: 'a', limits: { maxSeconds: 4 } }), 'bad-input'],
      ['bad job id', host.start({ jobId: 'a b' }), 'bad-input'],
      ['bad device', host.start({ jobId: 'a', gpu: { devices: 'x' } }), 'bad-input'],
    ];
    for (const [label, p, code] of cases) expect((await err(p))?.code, label).toBe(code);
    expect((await err(setup({ MODAL_GPU_IMAGE_ID: '' }).host.start({ jobId: 'a', gpu: {} })))?.code).toBe('start-failed');
    expect((await err(setup({ MODAL_IMAGE_ID: 'viralfarm-worker' }).host.start({ jobId: 'a' })))?.code).toBe('bad-input');
    const unknown = setup({ MODAL_IMAGE_ID: 'im-NotThere000000000000' });
    expect((await err(unknown.host.start({ jobId: 'a' })))?.message).toMatch(/not available/);
    expect(api.createCalls + unknown.api.createCalls).toBe(0);
  });

  it('creation: a transient fault is tried again (MODAL_CREATE_RETRIES), a refusal is not; a card Modal cannot give is gpu-unavailable, never a container without it', async () => {
    const a = setup();
    a.api.createFaults.push(unavailable(), unavailable());
    const c = await a.host.start({ jobId: 'retry' });
    expect(a.api.createCalls).toBe(3);
    await c.destroy();
    const b = setup({ MODAL_CREATE_RETRIES: '1' });
    b.api.createFaults.push(unavailable(), unavailable());
    expect((await err(b.host.start({ jobId: 'retry' })))?.code).toBe('host-unavailable');
    expect(b.api.createCalls).toBe(2);
    const r = setup();
    r.api.createFaults.push(new Error('InvalidError: memory too large'));
    expect((await err(r.host.start({ jobId: 'no' })))?.code).toBe('start-failed');
    expect(r.api.createCalls).toBe(1);
    const g = setup();
    g.api.createFaults.push(Object.assign(new Error('Sandbox could not be scheduled'), { name: 'ResourceExhaustedError' }));
    expect((await err(g.host.start({ jobId: 'gpu', gpu: {} })))?.code).toBe('gpu-unavailable');
    expect(g.api.running()).toEqual([]);
    expect(transient(Object.assign(new Error('x'), { code: 14 }))).toBe(true);
    expect(transient(new Error('read ECONNRESET'))).toBe(true);
    expect(transient(new Error('InvalidError: bad'))).toBe(false);
  });

  it('every command runs as the job\'s user, with no capabilities, no groups, no new privileges, and the in-box process, file-size and core limits', async () => {
    const { api, host } = setup();
    api.handlers.set('id', (p) => { p.out('uid=1001\n'); p.err('warn\n'); p.exit(3); });
    const c = await host.start({ jobId: 'user', limits: { pids: 99, workDiskMb: 64, tmpDiskMb: 32 } });
    const r = await c.run(['id', '-u'], { timeoutMs: 5000, env: { A: 'b' }, cwd: '/app', stdin: 'in' });
    expect(r).toMatchObject({ exitCode: 3, stdout: 'uid=1001\n', stderr: 'warn\n', timedOut: false, outputTruncated: false });
    const e = sbOf(api, c).execs.find((x) => x.cmd[0] === 'id')!;
    expect(e.argv.slice(0, 5)).toEqual(['prlimit', '--nproc=99:99', `--fsize=${64 << 20}:${64 << 20}`, '--core=0:0', '--']);
    expect(e.argv.slice(5, 13)).toEqual(['setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--inh-caps=-all', '--bounding-set=-all', '--no-new-privs', '--']);
    expect(e.argv[13]).toBe('sh');                                           // Modal's own variables dropped, the caller's kept
    expect(e.argv[15]).toMatch(/grep -E '\^\(MODAL_\|PIP_\|PYTHON/);
    expect(e.argv[15]).toContain("grep -vxE 'A'");
    expect(e.argv[16]).toBe('vf-job');
    expect(e.cmd).toEqual(['id', '-u']);
    expect(e).toMatchObject({ uid: 1001, env: { A: 'b' }, workdir: '/app' });
    expect(e.stdin.toString()).toBe('in');
    await c.run(['true'], { timeoutMs: 5000 });
    expect(sbOf(api, c).execs.at(-1)!.workdir).toBe('/app/job');            // the work folder by default
    // a credential in a command, its environment or its input is refused before anything runs
    const n = sbOf(api, c).execs.length;
    for (const p of [c.run(['curl', '-H', 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'], { timeoutMs: 1000 }), c.run(['true'], { timeoutMs: 1000, env: { MY_TOKEN: 'x' } }), c.run(['cat'], { timeoutMs: 1000, stdin: '-----BEGIN RSA PRIVATE KEY-----\nMII' })]) {
      expect((await err(p))?.code).toBe('secret-refused');
    }
    expect(sbOf(api, c).execs.length).toBe(n);
    await c.destroy();
  });

  it('a command over its time limit: EVERY process of the job is killed (Modal\'s own timeout would leave them), and the result says so', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'time' });
    const sb = sbOf(api, c);
    const escaped = c.run(['sleep', '300'], { timeoutMs: 60_000 });          // another command of the job, still running
    const t0 = Date.now();
    const r = await c.run(['sleep', '301'], { timeoutMs: 300 });
    expect(r).toMatchObject({ timedOut: true, exitCode: null });
    expect(Date.now() - t0).toBeLessThan(5000);
    const kill = sb.execs.find((x) => x.cmd[0] === 'sh' && /kill -9 -1/.test(x.cmd[2]))!;
    expect(kill.uid).toBe(1001);                                             // as the job's user: root's lease is out of its reach
    expect(kill.argv[0]).toBe('setpriv');                                    // not under prlimit: it starts even at the process limit
    expect((await escaped).exitCode).toBe(137);                              // the other command was killed with it
    expect([...sb.procs].filter((p) => p.uid === 1001)).toEqual([]);
    expect(sb.running).toBe(true);                                           // the container carries on
    await c.destroy();
  });

  it('a kill that cannot run ends the Sandbox: the control plane never leaves code it cannot stop', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'nokill' });
    const sb = sbOf(api, c);
    sb.killWorks = false;
    const r = await c.run(['sleep', '300'], { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(sb.running).toBe(false);
    expect(sb.terminateCalls).toBeGreaterThan(0);
    expect((await err(c.run(['true'], { timeoutMs: 1000 })))?.code).toBe('gone');
  });

  it('output is cut at its limit and the rest drained, not held', async () => {
    const { api, host } = setup();
    api.handlers.set('flood', async (p) => { const chunk = Buffer.alloc(64 * 1024, 65); for (let i = 0; i < 48; i++) { p.out(chunk); await new Promise((r) => setImmediate(r)); } p.exit(0); });
    const c = await host.start({ jobId: 'flood' });
    const r = await c.run(['flood'], { timeoutMs: 10_000, maxOutputBytes: 1 << 20 });
    expect(r).toMatchObject({ exitCode: 0, outputTruncated: true });
    expect(r.stdout.length).toBe(1 << 20);
    await c.destroy();
  });

  it('files in and out as tar through the same strict reader: changed and deleted files, copyOutTo, sockets named, processes stopped first', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'files' });
    const sb = sbOf(api, c);
    await c.copyIn(files({ 'film.js': 'export default 1;', 'notes/keep.txt': 'same', 'notes/old.txt': 'gone' }));
    expect([...sb.files.keys()].sort()).toEqual(['film.js', 'notes/keep.txt', 'notes/old.txt']);
    const tarIn = sb.execs.find((x) => x.cmd[0] === 'tar' && x.cmd.includes('-x'))!;
    expect(tarIn).toMatchObject({ uid: 1001 });
    expect(tarIn.cmd).toEqual(['tar', '-x', '-f', '-', '-C', '/app/job', '--no-same-owner', '--no-same-permissions', '-m']);
    // the stage: one file changed, one new, one deleted
    sb.files.set('film.js', Buffer.from('export default 2;'));
    sb.files.set('parts/seg.mp4', Buffer.from('seg'));
    sb.files.delete('notes/old.txt');
    sb.tarErr = 'tar: ./sock: socket ignored\n';
    const bg = c.run(['sleep', '100'], { timeoutMs: 60_000 });
    const out = await c.copyOut();
    expect((await bg).exitCode).toBe(137);                                   // stopped before the copy (stopProcesses)
    const order = sb.execs.map((x) => x.cmd[0]);
    expect(order.lastIndexOf('sh')).toBeLessThan(order.lastIndexOf('tar'));
    expect([...out.changed.keys()].sort()).toEqual(['film.js', 'parts/seg.mp4']);
    expect(out.deleted).toEqual(['notes/old.txt']);
    expect(out.skipped).toEqual(['sock']);
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-modal-out-'));
    try {
      const to = await c.copyOutTo(dest);
      expect(fs.readFileSync(path.join(dest, 'parts/seg.mp4'), 'utf8')).toBe('seg');
      expect(to.changed.get('film.js')).toMatchObject({ size: 17 });
      expect(fs.existsSync(path.join(dest, 'notes/keep.txt'))).toBe(false);   // unchanged: not left behind
    } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    // copy-in refuses names outside the work folder and credentials, before anything runs
    expect((await err(c.copyIn(files({ '../x': 'y' }))))?.code).toBe('bad-input');
    expect((await err(c.copyIn(files({ 'cfg': 'postgres://u:hunter2hunter2@db/x' }))))?.code).toBe('secret-refused');
    await c.destroy();
  });

  it('what comes out is never trusted: a link, ".." or an archive over the limit is refused, the stream cut at once, the tar still running in the Sandbox killed, nothing left behind', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'hostile', limits: { workDiskMb: 1 } });
    const sb = sbOf(api, c);
    const entry = (name: string, type: string, link = '') => {
      const h = Buffer.alloc(512);
      h.write(name, 0, 100); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
      h.write('00000000000\0', 124); h.write('00000000000\0', 136); h.write(type, 156, 1); h.write(link, 157, 100);
      h.write('ustar\0', 257); h.write('00', 263); h.fill(' ', 148, 156);
      let s = 0; for (const b of h) s += b; h.write(s.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      return h;
    };
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-modal-hostile-'));
    try {
      for (const [label, archive, code, why] of [
        ['a symbolic link', Buffer.concat([packTar(files({ 'a.txt': 'a' })).subarray(0, 1024), entry('leak', '2', '/etc/passwd'), Buffer.alloc(1024)]), 'copy-out-refused', /symbolic link/],
        ['a name with ".."', Buffer.concat([entry('../escape', '0'), Buffer.alloc(1024)]), 'copy-out-refused', /\.\." part/],
        ['2 MiB in a 1 MiB work folder', packTar(new Map([['big.bin', Buffer.alloc(2 << 20)], ['after.txt', Buffer.from('x')]])), 'copy-out-too-large', /more than/],
        // a folder listed before its files, then a link: the folders made on the way are removed too (found on Modal)
        ['a file in new folders, then a link', Buffer.concat([entry('d/', '5'), (() => { const a = packTar(files({ 'd/e/f.txt': 'deep' })); return a.subarray(0, a.length - 1024); })(), entry('zz', '2', '/etc/passwd'), Buffer.alloc(1024)]), 'copy-out-refused', /symbolic link/],
      ] as const) {
        sb.tarOut = archive;
        const before = sb.execs.length;
        const e = await err(c.copyOutTo(dest, { stopProcesses: false }));
        expect(e?.code, label).toBe(code);
        expect(e?.message, label).toMatch(why);
        expect(fs.readdirSync(dest), label).toEqual([]);
        const after = sb.execs.slice(before).map((x) => x.cmd[0]);
        expect(after, label).toEqual(['tar', 'sh']);                         // the cut stream's tar is killed
        expect([...sb.procs].filter((p) => p.cmd[0] === 'tar'), label).toEqual([]);
      }
    } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    await c.destroy();
  });

  it('a Sandbox that ends on its own: preempted, a platform fault or no reason given is host-caused (lib/render returns what the render paid); its own memory limit or lifetime is not', async () => {
    for (const [reason, host] of [
      ['TERMINATION_REASON_PREEMPTED', true], ['TERMINATION_REASON_PLATFORM_ERROR', true], ['TERMINATION_REASON_EXITED', true],
      ['TERMINATION_REASON_SCHEDULING_TIMEOUT', true], [null, true],
      ['TERMINATION_REASON_MEMORY_LIMIT', false], ['TERMINATION_REASON_TIMEOUT', false],
      ['memory_limit', false], ['timeout', false], ['failed', true], ['preempted', true],   // as Modal's status gives them (lower-case, measured)
    ] as const) {
      expect(hostCausedReason(reason), String(reason)).toBe(host);
      const s = setup();
      const c = await s.host.start({ jobId: 'end', stage: 'render', gpu: {} });
      const running = c.run(['sleep', '100'], { timeoutMs: 60_000 });
      await new Promise((r) => setTimeout(r, 20));
      const sb = sbOf(s.api, c);
      sb.end(reason as string);
      if (reason === null) sb.reason = null;
      const e = await err(running);
      expect(e?.code, String(reason)).toBe('gone');
      expect(c.hostCaused, String(reason)).toBe(host);
      expect(c.notes?.join(' '), String(reason)).toContain(reason ?? 'reason not given');
      expect(s.usage).toHaveLength(1);
      expect(s.usage[0]).toMatchObject({ ended: reason ?? 'unknown', hostCaused: host, sandboxId: sb.id });
      expect((await err(c.copyOut()))?.code).toBe('gone');
      await c.destroy();
      expect(s.usage).toHaveLength(1);                                       // its end is recorded once
    }
  });

  it('the lease: the Sandbox\'s main process ends it when not renewed for MODAL_LEASE_SECONDS; this process renews it every quarter; destroy stops renewing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { api, host } = setup();
    const c = await host.start({ jobId: 'lease' });
    const sb = sbOf(api, c);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sb.leaseTouches).toBe(2);
    expect(sb.execs.filter((x) => x.cmd[0] === 'touch').every((x) => x.uid === 0)).toBe(true);
    await c.destroy();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sb.leaseTouches).toBe(2);
    vi.useRealTimers();
    // the main process's own script, run here with a lease file of its own and 1 s: it ends (exit 3) once not renewed
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-lease-'));
    try {
      const script = leaseCommand(1)[2].replace('/root/.vf-lease', path.join(dir, 'lease'));
      const t0 = Date.now();
      const r = spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 30_000 });
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(/lease expired/);
      expect(Date.now() - t0).toBeLessThan(16_000);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 40_000);

  it('the sweep: Sandboxes of an owner on this machine that has ended are terminated; a live owner\'s and another machine\'s are left (their lease ends them)', async () => {
    const { api, host } = setup();
    const dead = api.plant({ vf_role: 'job-container', vf_owner: `${machineTag()}.4194000.123` });
    const live = api.plant({ vf_role: 'job-container', vf_owner: modalOwner() });
    const other = api.plant({ vf_role: 'job-container', vf_owner: '0123456789abcdef.1.1' });
    const notOurs = api.plant({ team: 'x' });
    expect(modalOwnerGone(`${machineTag()}.4194000.123`)).toBe(true);
    expect(modalOwnerGone(modalOwner())).toBe(false);
    expect(await host.sweep()).toEqual([dead.id]);
    expect([dead, live, other, notOurs].map((s) => s.running)).toEqual([false, true, true, true]);
  });

  it('REQ-TECH-80\'s facts: each container reports what it was asked for and its start and end, once, and the usage log gets one JSON line', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vf-usage-')), 'usage.jsonl');
    const { api, host, usage } = setup({ MODAL_USAGE_LOG: log });
    const c = await host.start({ jobId: 'cost', stage: 'render', gpu: {}, limits: { cpus: 8, memoryMb: 16384, maxSeconds: 600 } });
    await c.destroy();
    await c.destroy();
    expect(usage).toHaveLength(1);
    const u = usage[0];
    expect(u).toMatchObject({ host: 'modal', sandboxId: api.sandboxes[0].id, jobId: 'cost', stage: 'render', gpu: 'T4', cpu: 8, memoryMiB: 16384, lifetimeSeconds: 600, ended: 'destroyed', hostCaused: false });
    for (const k of ['requestedAt', 'startedAt', 'endedAt'] as const) expect(Date.parse(u[k]!)).toBeGreaterThan(0);
    expect(Date.parse(u.endedAt!)).toBeGreaterThanOrEqual(Date.parse(u.startedAt));
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).sandboxId).toBe(u.sandboxId);
    fs.rmSync(path.dirname(log), { recursive: true, force: true });
  });

  it('destroy is idempotent; calls at once wait for the same removal; a start whose work folder cannot be made leaves no Sandbox', async () => {
    const { api, host } = setup();
    const c = await host.start({ jobId: 'd' });
    await Promise.all([c.destroy(), c.destroy()]);
    expect(sbOf(api, c).terminateCalls).toBe(1);
    expect((await err(c.run(['true'], { timeoutMs: 1000 })))?.code).toBe('gone');
    api.handlers.set('sh', (p) => { if (/^install /.test(p.cmd[2] ?? '')) { p.err('install: cannot create directory\n'); p.exit(1); } else p.exit(0); });
    expect((await err(host.start({ jobId: 'nofolder' })))?.code).toBe('start-failed');
    expect(api.running()).toEqual([]);
  });

  it('RENDER_MAX_CONCURRENT: one render more than the limit waits and then runs (lib/render\'s slots over Modal containers, a card each)', async () => {
    const { api, host } = setup();
    api.handlers.set('render', async (p) => { await new Promise((r) => setTimeout(r, 150)); p.exit(0); });
    const slots = new RenderSlots();
    let peak = 0;
    const waited: number[] = [];
    const one = async (i: number) => {
      const asked = Date.now();
      // on Modal every render has its own card (ModalHost.cardPerContainer): no card is shared, only the count limits
      const release = await slots.acquire({ cards: host.cardPerContainer ? [] : ['*'], max: 2, maxWaitMs: 10_000 });
      waited[i] = Date.now() - asked;
      try {
        const c = await host.start({ jobId: `r${i}`, stage: 'render', gpu: {} });
        peak = Math.max(peak, api.running().length);
        expect((await c.run(['render'], { timeoutMs: 5000 })).exitCode).toBe(0);
        await c.destroy();
      } finally { release(); }
    };
    await Promise.all([0, 1, 2].map(one));
    expect(peak).toBe(2);
    expect(api.sandboxes).toHaveLength(3);
    expect(waited.filter((w) => w >= 100)).toHaveLength(1);                   // the third waited for a slot, then ran
    expect(api.running()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Live, on Modal
// ---------------------------------------------------------------------------------------------------------------------

const live = process.env.JOB_HOST_TESTS === 'modal';
const liveSkip = !live ? 'set JOB_HOST_TESTS=modal (and run through tools/modal-probe/with-modal-env.sh with MODAL_IMAGE_ID) to run these on Modal'
  : !process.env.MODAL_TOKEN_ID || !process.env.MODAL_TOKEN_SECRET ? 'Modal\'s token is not in the environment'
    : !process.env.MODAL_IMAGE_ID ? 'MODAL_IMAGE_ID is not set' : null;
if (liveSkip && live) console.warn(`REQ-TECH-89 live: SKIPPED: ${liveSkip}`);

describe.skipIf(!!liveSkip)('REQ-TECH-89 live: what only a real Modal Sandbox can show', () => {
  const small = { cpus: 0.25, memoryMb: 1024, maxSeconds: 300 };

  it('the drop, the in-box limits and the time limit hold under gVisor; the Sandbox ends with Modal\'s own reason; Modal\'s figure for it can be read', async () => {
    const usage: ContainerUsage[] = [];
    const host = new ModalHost({ onUsage: (u) => usage.push(u) });
    const c = await host.start({ jobId: 'live-guarantees', namePrefix: 'vf-test-host-', limits: { ...small, pids: 64, workDiskMb: 16, tmpDiskMb: 16 } });
    try {
      const who = await c.run(['sh', '-c', 'id -u; id -g; grep -E "^(CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):" /proc/self/status; grep -E "^Max (processes|file size|core file size)" /proc/self/limits'], { timeoutMs: 30_000 });
      console.log(`REQ-TECH-89 live, the job's user: ${who.stdout.replace(/\n/g, ' | ')}`);
      const [uid, gid, ...rest] = who.stdout.trim().split('\n');
      expect([uid, gid]).toEqual(['1001', '1001']);
      const st = Object.fromEntries(rest.slice(0, 5).map((l) => l.split(':\t')));
      expect(st).toMatchObject({ CapPrm: '0000000000000000', CapEff: '0000000000000000', CapBnd: '0000000000000000', CapAmb: '0000000000000000', NoNewPrivs: '1' });
      const lim = rest.slice(5).join('\n');
      expect(lim).toMatch(/^Max file size\s+16777216\s+16777216/m);
      expect(lim).toMatch(/^Max core file size\s+0\s+0/m);
      expect(lim).toMatch(/^Max processes\s+64\s+64/m);
      const fork = await c.run(['bash', '-c', 'for i in $(seq 1 200); do sleep 30 & done 2>&1 | tail -1; ps -u 1001 -o pid= | wc -l'], { timeoutMs: 60_000 });
      console.log(`REQ-TECH-89 live, 200 background sleeps under a limit of 64: ${fork.stdout.replace(/\n/g, ' | ')}`);
      expect(fork.stdout).toMatch(/Resource temporarily unavailable|fork/i);
      const big = await c.run(['sh', '-c', 'dd if=/dev/zero of=big bs=1M count=32 2>&1 | tail -2; ls -l big | cut -d" " -f5'], { timeoutMs: 60_000 });
      console.log(`REQ-TECH-89 live, a 32 MiB file under a 16 MiB file-size limit: ${big.stdout.replace(/\n/g, ' | ')}`);
      expect(Number(big.stdout.trim().split('\n').pop())).toBeLessThanOrEqual(16 << 20);
      const t0 = Date.now();
      const r = await c.run(['sh', '-c', 'setsid sh -c "sleep 300" & (sleep 300 &); nohup sleep 300 >/dev/null 2>&1 & echo started; sleep 300'], { timeoutMs: 3000 });
      expect(r).toMatchObject({ timedOut: true, exitCode: null });
      const left = await c.run(['sh', '-c', 'ps -u 1001 -o comm= | grep -c sleep; ps -u 0 -o args= | grep -c "vf-lease"'], { timeoutMs: 30_000 });
      console.log(`REQ-TECH-89 live, a 3 s limit on a command whose children escaped its group: ${Date.now() - t0} ms; job sleeps left, lease processes: ${left.stdout.trim().replace(/\n/g, ' ')}`);
      expect(left.stdout.trim().split('\n')[0]).toBe('0');
      expect(Number(left.stdout.trim().split('\n')[1])).toBeGreaterThanOrEqual(1);   // root's lease is out of the job's reach
    } finally { await c.destroy(); }
    const api = await host.api();
    const sb = await api.fromId((c as ModalJobContainer).sandboxId);
    const state = await sb.state();
    console.log(`REQ-TECH-89 live, after destroy: ${JSON.stringify(state)}; Modal's figure for it: ${JSON.stringify(await sb.stats?.())}; usage: ${JSON.stringify(usage[0])}`);
    expect(state.running).toBe(false);
    expect(usage).toHaveLength(1);
    await host.close();
  }, 300_000);

  it('the lease: a Sandbox whose owner stops renewing it ends by itself within MODAL_LEASE_SECONDS (+ 5 s)', async () => {
    const host = new ModalHost({ env: { ...process.env, MODAL_LEASE_SECONDS: '30' } });
    const c = await host.start({ jobId: 'live-lease', namePrefix: 'vf-test-host-', limits: small }) as ModalJobContainer;
    const api = await host.api();
    const sb = await api.fromId(c.sandboxId);
    try {
      (c as unknown as { stopLease(): void }).stopLease();                    // as if this process had died
      const t0 = Date.now();
      let st = await sb.state();
      while (st.running && Date.now() - t0 < 90_000) { await new Promise((r) => setTimeout(r, 2000)); st = await sb.state(); }
      console.log(`REQ-TECH-89 live, lease of 30 s not renewed: the Sandbox ended after ${Date.now() - t0} ms: ${JSON.stringify(st)}`);
      expect(st.running).toBe(false);
      expect(Date.now() - t0).toBeLessThan(60_000);
    } finally { await c.destroy(); await host.close(); }
  }, 150_000);

  it('the sweep: a Sandbox whose owner process was killed (SIGKILL) is terminated by the next start\'s sweep on the same machine', async () => {
    const script = path.join(os.tmpdir(), `vf-modal-orphan-${process.pid}.mts`);
    fs.writeFileSync(script, `import { ModalHost } from ${JSON.stringify(path.join(ROOT, 'lib', 'host', 'index.ts'))};
const c = await new ModalHost().start({ jobId: 'live-orphan', namePrefix: 'vf-test-host-', limits: { cpus: 0.25, memoryMb: 1024, maxSeconds: 300 } });
console.log('SANDBOX ' + c.sandboxId);
setInterval(() => {}, 1000);
`);
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    try {
      const id = await new Promise<string>((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => reject(new Error(`no Sandbox within 120 s: ${out}`)), 120_000);
        child.stdout.on('data', (b) => { out += b; const m = /SANDBOX (\S+)/.exec(out); if (m) { clearTimeout(t); resolve(m[1]); } });
        child.stderr.on('data', (b) => { out += b; });
      });
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
      const host = new ModalHost();
      const swept = await host.sweep();
      console.log(`REQ-TECH-89 live, the owner killed: the sweep terminated ${JSON.stringify(swept)}`);
      expect(swept).toContain(id);
      const st = await (await (await host.api()).fromId(id)).state();
      expect(st.running).toBe(false);
      await host.close();
    } finally { try { child.kill('SIGKILL'); } catch { /* gone */ } fs.rmSync(script, { force: true }); }
  }, 240_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// Live, through our own code: lib/render and lib/commands with JOB_HOST=modal (MODAL_LIVE_RENDER=1; it costs money:
// a T4 with 8 cores for about 7 minutes, and a small processor-only Sandbox for a minute)
// ---------------------------------------------------------------------------------------------------------------------

// With JOB_HOST=modal a block is priced from what the container asks for at Modal's rates (lib/host/price.ts, REQ-TECH-80).
// The live runs' configuration: Modal's published rates read on 2026-12-05 (docs/evidence/provider-costs.md section 3.1).
const LIVE_RATES = { MODAL_CPU_USD_PER_CORE_SECOND: '0.0000131', MODAL_MEMORY_USD_PER_GIB_SECOND: '0.00000222', MODAL_GPU_USD_PER_SECOND: 'T4:0.000150', MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER: '3' };
const renderSkip = liveSkip ?? (process.env.MODAL_LIVE_RENDER !== '1' ? 'set MODAL_LIVE_RENDER=1 to render on Modal (it costs money)'
  : !process.env.MODAL_GPU_IMAGE_ID ? 'MODAL_GPU_IMAGE_ID is not set' : null);

describe.skipIf(!!renderSkip)('REQ-TECH-89 live: the sample film rendered and a command session run through lib/render and lib/commands with JOB_HOST=modal', () => {
  it('the 7-second sample\'s draft and final in a T4 Sandbox through lib/render (RENDER_MODE=sandbox-gpu, JOB_HOST=modal)', async () => {
    const { RenderTool } = await import('../lib/render');
    const { purchaseCredits } = await import('../lib/credits');
    const { createLedgerTestDb, ENV: CREDITS_ENV, newCreator } = await import('./helpers/credits-db');
    const { SAMPLE_BEATS, SAMPLE_FILM, sampleWords, toneWav } = await import('./helpers/render-fixtures');
    const { randomUUID } = await import('node:crypto');
    const t = await createLedgerTestDb('modalrender');
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-modal-render-'));
    try {
      fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
      fs.copyFileSync(SAMPLE_FILM, path.join(ws, 'film', 'film.js'));
      fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), toneWav(6.6));
      fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(sampleWords()));
      const { creatorId } = await newCreator(t.pool);
      await purchaseCredits(t.pool, { creatorId, microCredits: 100_000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
      const projectId = randomUUID();
      // yesterday's measurement's settings: T4, 8 cores, 16 GiB, 4 browsers; the image is MODAL_GPU_IMAGE_ID (RENDER_GPU_IMAGE
      // is lib/render's required setting and selects nothing on Modal). JOB_RENDER_PIDS: Chromium's threads count against
      // the job user's process limit (a test value, not a decision).
      const env = {
        ...process.env, ...CREDITS_ENV, JOB_HOST: 'modal', RENDER_MODE: 'sandbox-gpu', RENDER_GPU_IMAGE: 'viralfarm-worker:gpu-test',
        RENDER_BLOCK_SECONDS: '30', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', ...LIVE_RATES,
        JOB_CONTAINER_PREFIX: 'vf-test-host-', JOB_RENDER_CPUS: '8', JOB_RENDER_MEMORY_MB: '16384', JOB_RENDER_PIDS: '4096', RENDER_CONCURRENCY: '4',
      };
      for (const [kind, lifetime] of [['draft', '600'], ['final', '900']] as const) {
        const infos: import('../lib/render').RenderInfo[] = [];
        const tool = new RenderTool({ db: t.pool, env: { ...env, JOB_RENDER_MAX_SECONDS: lifetime }, onRendered: (i) => infos.push(i) });
        const t0 = Date.now();
        const r = await tool.render({ kind, projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: SAMPLE_BEATS, signal: new AbortController().signal });
        const wall = Date.now() - t0;
        console.log(`REQ-TECH-89 live render ${kind}: ${JSON.stringify({ ok: r.ok, wallMs: wall, runningMs: Math.round(infos[0]?.runningMs ?? 0), blocks: infos[0]?.blocks, costMicroCredits: infos[0]?.costMicroCredits, renderer: infos[0]?.renderer, frames: infos[0]?.frames, filmSeconds: infos[0]?.filmSeconds, message: r.ok ? undefined : (r as { message?: string }).message?.slice(0, 600) })}`);
        expect(r.ok, JSON.stringify(r).slice(0, 1500)).toBe(true);
        expect(infos[0]).toMatchObject({ mode: 'sandbox-gpu', unsandboxed: false, outcome: 'video', frames: kind === 'draft' ? 105 : 210 });
        expect(infos[0].renderer).toMatch(/NVIDIA.*T4/);
        const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames,codec_name', '-of', 'json', path.join(ws, 'renders', `${kind}.mp4`)], { encoding: 'utf8' });
        console.log(`REQ-TECH-89 live render ${kind}: ffprobe ${probe.stdout.replace(/\s+/g, ' ')}`);
        expect(JSON.parse(probe.stdout).streams[0]).toMatchObject(kind === 'draft' ? { width: 540, height: 960, nb_read_frames: '105' } : { width: 1080, height: 1920, nb_read_frames: '210' });
      }
    } finally { await t.drop(); fs.rmSync(ws, { recursive: true, force: true }); }
  }, 1_800_000);

  it('a command session through lib/commands (commandSessions, its host chosen by JOB_HOST=modal): a few ffmpeg commands on a file', async () => {
    const { commandSessions } = await import('../lib/commands');
    const { purchaseCredits } = await import('../lib/credits');
    const { createLedgerTestDb, ENV: CREDITS_ENV, newCreator } = await import('./helpers/credits-db');
    const { toneWav } = await import('./helpers/render-fixtures');
    const { randomUUID } = await import('node:crypto');
    const t = await createLedgerTestDb('modalcmd');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-modal-cmd-'));
    try {
      const ws = path.join(root, 'ws'), scratch = path.join(root, 'scratch');
      fs.mkdirSync(path.join(ws, 'voice'), { recursive: true }); fs.mkdirSync(scratch);
      fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), toneWav(6.6));
      const { creatorId } = await newCreator(t.pool);
      await purchaseCredits(t.pool, { creatorId, microCredits: 10_000 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
      const env = {
        ...process.env, ...CREDITS_ENV, JOB_HOST: 'modal', AGENT_COMMANDS: '1', COMMAND_IMAGE: 'viralfarm-worker:test', COMMAND_TIMEOUT_SECONDS: '60', COMMAND_MAX_OUTPUT_BYTES: '65536',
        COMMAND_CONTAINER_IDLE_SECONDS: '120', COMMAND_BLOCK_SECONDS: '30', ...LIVE_RATES,
        JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '2048', JOB_COMMAND_MAX_SECONDS: '600',
      };
      const records: unknown[] = [];
      const ac = new AbortController();
      const session = commandSessions({ db: t.pool, env, namePrefix: 'vf-test-host-' })({
        projectId: randomUUID(), creatorId, turnId: randomUUID(), workspaceDir: ws, scratchDir: scratch, signal: ac.signal, record: async (r) => { records.push(r); },
      });
      const cmds = [
        'ffprobe -v error -show_entries format=duration -of csv=p=0 voice/narration.wav',
        'ffmpeg -hide_banner -nostats -y -i voice/narration.wav -af volumedetect -f null - 2>&1 | grep -E "mean_volume|max_volume"',
        'mkdir -p work && ffmpeg -v error -y -i voice/narration.wav -t 2 -ar 22050 work/clip.wav && ls -l work/clip.wav | cut -d" " -f5',
        'ffmpeg -v error -y -f lavfi -i testsrc=size=320x240:rate=10 -t 1 work/test.mp4 && ffprobe -v error -count_frames -select_streams v:0 -show_entries stream=nb_read_frames -of csv=p=0 work/test.mp4',
      ];
      const t0 = Date.now();
      try {
        for (const command of cmds) {
          const r = await session.run({ command, signal: ac.signal });
          console.log(`REQ-TECH-89 live command (${r.durationMs} ms, ${r.ended}, ${r.costMicroCredits} micro-credits): ${command.slice(0, 60)} -> ${r.stdout.trim().replace(/\n/g, ' | ').slice(0, 200)} ${r.stderr.trim().slice(0, 200)}`);
          expect(r.ended, r.stderr).toBe('exit');
          expect(r.exitCode).toBe(0);
        }
      } finally { await session.close('the test turn ended'); }
      console.log(`REQ-TECH-89 live command session: ${cmds.length} commands, ${Date.now() - t0} ms from the first command to the end of the session; records ${records.length}; files brought back: ${fs.readdirSync(path.join(ws, 'work')).join(', ')}`);
      expect(records).toHaveLength(cmds.length);
      expect(fs.existsSync(path.join(ws, 'work', 'clip.wav'))).toBe(true);
    } finally { await t.drop(); fs.rmSync(root, { recursive: true, force: true }); }
  }, 600_000);
});
