// The local worker host: one hardened Docker container per job, driven through the `docker` command line
// (REQ-TECH-41, 42, 43). For tests and development. No network at all: the control plane drives the
// container with `docker exec` and moves files through tar streams, so the container needs no address.
//
// Why each `docker run` flag (see startArgs below):
//   --rm                      the container and its writable layer are deleted when it stops, for whatever
//                             reason (destroy, the time limit, a crash): nothing a job wrote survives (41).
//   --pull never              only the image built from worker/Dockerfile is used, never one fetched by tag.
//   --init                    a tiny init as process 1 reaps processes and forwards signals.
//   --user 65534:65534        the container's own processes (init and the total-time timer) run as `nobody`,
//                             and every job command runs (docker exec -u) as 1001:1001, `pwuser`, the base
//                             image's user without administrator rights (43). Two users, so that killing
//                             "every process the job has" (`kill -9 -1` as the job's user) cannot reach the
//                             timer, and the job cannot signal it either.
//   --read-only               the image's files cannot be changed; the only writable places are the three
//                             size-limited temporary file systems below, which vanish with the container (41).
//   --cap-drop ALL            no Linux capabilities. None is needed: rendering, ffmpeg, node and tar all
//                             ran without any (tests/req-tech-41.spec.ts renders in this container).
//   --security-opt no-new-privileges
//                             a set-user-id program cannot raise privileges (sudo, su, a planted binary).
//   (seccomp)                 Docker's default profile is kept, not loosened; it also blocks the user
//                             namespaces Chromium's own sandbox would need (see the report on Chromium below).
//   --network none            no interface but loopback: no DNS, no internet, no host, no gateway, no cloud
//                             metadata address (43). An allow-list with entries is refused, not faked.
//   --ipc private             shared memory of its own, not the host's or another container's.
//   --cgroupns private        sees only its own control group.
//   --cpus, --memory, --memory-swap (= memory: no swap), --pids-limit
//                             the processor, memory and process limits (43). Temporary file systems count
//                             against the memory limit, so filling the disk cannot take memory from others.
//   --tmpfs <work folder>     the work folder: empty at start, size-limited (bytes, and files by nr_inodes, so
//                             millions of empty files cannot be made), owned by the job's user, mode
//                             0700, nosuid, nodev, noexec (node runs scripts without the exec bit; nothing
//                             the job writes can be run as a program).
//   --tmpfs /tmp, --shm-size  the smallest relaxation rendering needs: Chromium writes its profile to the
//                             temporary folder and passes frames between its processes through /dev/shm
//                             (Docker's default 64 MiB is too small for 1080 x 1920 frames). Both are
//                             size-limited, nosuid, nodev, noexec, and die with the container.
//   -e HOME=/tmp              the user's home in the image is read-only; fontconfig and Chromium write caches.
//   --ulimit core=0           no core dumps (they could hold anything the process held).
//   --hostname job            the control plane's host name is not leaked.
//   (gpu option only)         `--gpus ...` and a mask over the driver daemon's socket, nothing else: see gpuArgs below.
//                             Off unless StartOptions.gpu is given; without it these arguments are not there at all.
//   sleep <maxSeconds>        the main process: when the total time is up it ends, the container stops, every
//                             process in it dies and --rm deletes it, whether or not the control plane is alive.
//   (owner label, the lease)  added by DockerHost.start, not by startArgs' default (fix round 6; the Verifier's
//                             tests/render-verify-tool-orphan.spec.ts): the label viralfarm.owner=<host>/<pid>/<start>
//                             names the process that started the container, and right after `docker run` a lease is
//                             started in it as the timer's user: `docker exec -i ... sh -c 'cat >/dev/null; kill -9 -1'`,
//                             its standard input a pipe from this process. When this process ends, however it ends
//                             (SIGKILL included), the pipe closes, `cat` sees the end, and `kill -9 -1` ends the timer
//                             and with it the container (measured: gone within 3 s). The job's user cannot signal the
//                             lease (another user). A container whose lease never started (this process died between
//                             `docker run` and the lease) is removed by the sweep the next DockerHost.start on the
//                             same machine makes (sweepOrphans: owner's process gone), and by its own lifetime.
//   (gpu option only)         the card's memory watchdog (./gpuwatch.ts), see there.
//
// Chromium: the render runs with `--no-sandbox` (engine/tools/page.mjs). Its own sandbox cannot start here:
// it needs either user namespaces (blocked by Docker's default seccomp profile, and `unshare -U` fails in
// the container) or its set-user-id helper (not set-user-id in the image, and no-new-privileges forbids it).
// Turning either on would mean loosening the container, which is the actual security boundary; it is not done.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertValidLimits, copyOutLimits, hostConfig, STAGE_NAME, type HostConfig } from './config';
import { openSafeFile, realDestination } from './files';
import { cardsFreeMb, GpuWatch, gpuWatchConfig, WatchVerdict } from './gpuwatch';
import { assertNoSecrets, assertSafeEnv, SECRET_NAME } from './secrets';
import { packTar, StrictTarStream, type EntrySink } from './tar';
import {
  HostError, type ContainerLimits, type CopyOutOptions, type CopyOutResult, type CopyOutToResult, type FileSet, type GpuOptions, type JobContainer, type SavedFile,
  type RunOptions, type RunResult, type StartOptions, type WorkerHost,
} from './types';

/** Only what the docker client itself needs from the control plane's environment: never the app's keys. */
const DOCKER_CLIENT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'XDG_RUNTIME_DIR'];

function clientEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of DOCKER_CLIENT_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

interface Raw { code: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; truncated: boolean; durationMs: number }

/** Runs the docker client. Never rejects for a non-zero exit; rejects only if docker cannot be started. */
function docker(args: string[], o: { input?: Buffer; timeoutMs?: number; maxBytes?: number; onTimeout?: () => Promise<void>; abortOnOverflow?: boolean } = {}): Promise<Raw> {
  const maxBytes = o.maxBytes ?? 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const p = spawn('docker', args, { env: clientEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let outLen = 0, errLen = 0, truncated = false, timedOut = false, done = false;
    const take = (which: 'out' | 'err') => (b: Buffer) => {
      if (which === 'out') {
        if (outLen + b.length > maxBytes) { truncated = true; const keep = maxBytes - outLen; if (keep > 0) { out.push(b.subarray(0, keep)); outLen += keep; } if (o.abortOnOverflow) p.kill('SIGKILL'); return; }
        out.push(b); outLen += b.length;
      } else {
        if (errLen + b.length > maxBytes) { truncated = true; const keep = maxBytes - errLen; if (keep > 0) { err.push(b.subarray(0, keep)); errLen += keep; } return; }
        err.push(b); errLen += b.length;
      }
    };
    p.stdout.on('data', take('out'));
    p.stderr.on('data', take('err'));
    let timer: NodeJS.Timeout | undefined;
    if (o.timeoutMs) {
      timer = setTimeout(async () => {
        timedOut = true;
        try { if (o.onTimeout) await o.onTimeout(); } catch { /* the backstop below still applies */ }
        setTimeout(() => { if (!done) p.kill('SIGKILL'); }, 3000).unref();
      }, o.timeoutMs);
    }
    p.on('error', (e) => { done = true; if (timer) clearTimeout(timer); reject(new HostError('host-unavailable', `cannot run the docker client: ${e.message}`)); });
    p.on('close', (code) => {
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated, durationMs: Date.now() - t0 });
    });
    p.stdin.on('error', () => { /* the command may exit before reading all its input */ });
    if (o.input) p.stdin.end(o.input); else p.stdin.end();
  });
}

/** The user the container's own processes run as: `nobody`, never the job's user. */
const HOST_USER = 65534;
/**
 * Runs the docker client and hands its stdout to `onChunk` piece by piece, holding none of it. If `onChunk`
 * throws, the client is killed at once and the error returned. stderr is kept up to 64 KiB.
 */
function dockerStream(args: string[], onChunk: (b: Buffer) => void, o: { timeoutMs: number }): Promise<{ code: number | null; stderr: string; timedOut: boolean; error: unknown }> {
  return new Promise((resolve, reject) => {
    const p = spawn('docker', args, { env: clientEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let error: unknown = null, timedOut = false, errLen = 0;
    const err: Buffer[] = [];
    const stop = () => { p.kill('SIGKILL'); p.stdout.destroy(); };
    p.stdout.on('data', (b: Buffer) => {
      if (error) return;
      try { onChunk(b); } catch (e) { error = e; stop(); }
    });
    p.stderr.on('data', (b: Buffer) => { if (errLen < 65536) { err.push(b); errLen += b.length; } });
    const timer = setTimeout(() => { timedOut = true; stop(); }, o.timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(new HostError('host-unavailable', `cannot run the docker client: ${e.message}`)); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr: Buffer.concat(err).toString(), timedOut, error }); });
  });
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_PREFIX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/;
const IMAGE = /^[a-z0-9][a-z0-9._\/:@-]{0,254}$/;

/** `all` or one card's index. */
const GPU_DEVICES = /^(all|\d{1,2})$/;

/**
 * The arguments the `gpu` option adds to `docker run`, and nothing else changes (RENDER_MODE=sandbox-gpu; measured
 * 2026-12-04 with Docker 29 and NVIDIA Container Toolkit 1.19.1, docs/research/render-gpu-container-2026-12-04.md):
 *   --gpus <all | device=N>,capabilities=graphics
 *       the NVIDIA runtime hook puts in the card's device nodes (/dev/nvidia0, /dev/nvidiactl, /dev/nvidia-modeset,
 *       /dev/nvidia-uvm, /dev/nvidia-uvm-tools, and the card's DRM nodes under /dev/dri), the
 *       driver's user-space libraries, tools and configuration files (read-only binds), and adds the groups `video`
 *       and `render` to the process so the job's user can open those nodes. It adds NO Linux capability (all stay
 *       dropped), no network interface, no host socket but the one masked below, nothing from the host's home, X or
 *       Wayland. `capabilities=graphics` states what is needed; this toolkit version injects its whole driver set
 *       anyway (measured: the same mounts with and without it).
 *   --tmpfs /run/nvidia-persistenced:ro,...,size=1k
 *       the hook also binds the host's nvidia-persistenced socket (world-writable) into the container; a job could
 *       talk to that host daemon. An empty read-only folder over it hides it (measured: connect fails, ENOENT) and
 *       drawing does not need it.
 */
export function gpuArgs(gpu: GpuOptions): string[] {
  const devices = gpu.devices ?? 'all';
  if (!GPU_DEVICES.test(devices)) throw new HostError('bad-input', `gpu.devices is "all" or one card's index, not ${JSON.stringify(devices)}`);
  return ['--gpus', `${devices === 'all' ? 'all' : `device=${devices}`},capabilities=graphics`, '--tmpfs', '/run/nvidia-persistenced:ro,nosuid,nodev,noexec,size=1k,mode=0555'];
}

export const OWNER_LABEL = 'viralfarm.owner';

/** A process's start time in clock ticks since boot (/proc/<pid>/stat, field 22), or null if it is not running. */
function processStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

/** This process as a container's owner: <host>/<pid>/<start time>. A pid reused by another process has another start. */
export function ownerId(pid = process.pid): string {
  return `${os.hostname().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)}/${pid}/${processStart(pid) ?? '0'}`;
}

/** True if the owner a label names is a process on this machine that is no longer running. */
export function ownerGone(owner: string): boolean {
  const m = /^([^/]+)\/(\d+)\/(\d+)$/.exec(owner);
  if (!m || m[1] !== ownerId().split('/')[0]) return false;   // another machine's, or not ours to judge
  return processStart(Number(m[2])) !== m[3];
}

/**
 * Removes the job containers on this Docker daemon whose owner (the label) was a process on this machine that has
 * ended: containers a killed control plane left behind before their lease started. Containers without the label (an
 * older control plane's), another machine's, or a live owner's are never touched. Returns the names removed.
 */
export async function sweepOrphans(): Promise<string[]> {
  const r = await docker(['ps', '-a', '--filter', 'label=viralfarm.role=job-container', '--filter', `label=${OWNER_LABEL}`, '--format', `{{.Names}}\t{{.Label "${OWNER_LABEL}"}}`], { timeoutMs: 30_000 });
  if (r.code !== 0) return [];
  const gone = r.stdout.toString().split('\n').map((l) => l.split('\t')).filter(([n, o]) => n && o && ownerGone(o)).map(([n]) => n);
  if (gone.length) await docker(['rm', '-f', '-v', ...gone], { timeoutMs: 120_000 });
  return gone;
}

/**
 * The `docker run` arguments for a job's container. Exported so a test can read exactly what is passed. Without
 * `gpu` they are what they were before the option existed (tests/render-gpu-container.spec.ts compares).
 */
export function startArgs(name: string, jobId: string, image: string, limits: ContainerLimits, cfg: HostConfig, env: [string, string][], stage?: string, gpu?: GpuOptions, owner?: string): string[] {
  const [uid, gid] = cfg.user.split(':');
  const fsOpts = 'rw,nosuid,nodev,noexec';
  return [
    'run', '-d', '--rm', '--name', name,
    '--label', 'viralfarm.role=job-container', '--label', `viralfarm.job=${jobId}`,
    ...(stage ? ['--label', `viralfarm.stage=${stage}`] : []),
    ...(owner ? ['--label', `${OWNER_LABEL}=${owner}`] : []),
    '--pull', 'never',
    '--init',
    '--user', `${HOST_USER}:${HOST_USER}`,
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--network', 'none',
    '--ipc', 'private',
    '--cgroupns', 'private',
    '--cpus', String(limits.cpus),
    '--memory', `${limits.memoryMb}m`, '--memory-swap', `${limits.memoryMb}m`,
    '--pids-limit', String(limits.pids),
    '--shm-size', `${limits.shmMb}m`,
    '--tmpfs', `${cfg.workDir}:${fsOpts},size=${limits.workDiskMb}m,nr_inodes=${limits.workFiles},mode=0700,uid=${uid},gid=${gid}`,
    '--tmpfs', `/tmp:${fsOpts},size=${limits.tmpDiskMb}m,mode=1777`,
    '--ulimit', 'core=0',
    '--hostname', 'job',
    '--workdir', cfg.workDir,
    '-e', 'HOME=/tmp',
    ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...(gpu ? gpuArgs(gpu) : []),
    '--entrypoint', 'sleep',
    image, String(limits.maxSeconds),
  ];
}

/** The lease's command, run as the timer's user: ends every process of that user (the timer) when its input ends. */
const LEASE = ['sh', '-c', 'echo lease; cat >/dev/null; kill -9 -1'];

/**
 * Starts the container's lease (see the header) and resolves once it runs in the container. Its input is a pipe from
 * this process that is never written: it ends when this process ends. Neither end keeps this process alive.
 */
function startLease(name: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn('docker', ['exec', '-i', '-u', `${HOST_USER}:${HOST_USER}`, name, ...LEASE], { env: clientEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    let said = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new HostError('start-failed', `the container's lease did not start within 30 s`)); }, 30_000);
    p.on('error', (e) => { clearTimeout(timer); reject(new HostError('host-unavailable', `cannot run the docker client: ${e.message}`)); });
    p.on('exit', (code) => { clearTimeout(timer); reject(new HostError('start-failed', `the container's lease ended at once (exit ${code})`)); });
    p.stdout!.on('data', (b: Buffer) => {
      said += b.toString();
      if (!said.includes('lease')) return;
      clearTimeout(timer);
      p.removeAllListeners('exit');
      p.stdout!.removeAllListeners('data');
      p.stdout!.resume();
      p.unref();
      (p.stdin as unknown as { unref?: () => void }).unref?.();
      (p.stdout as unknown as { unref?: () => void }).unref?.();
      resolve(p);
    });
    p.stdin!.on('error', () => { /* the lease ended with the container */ });
  });
}

/** The process-wide watchdog over the graphics card's memory (./gpuwatch.ts), made at the first gpu container. */
let gpuWatch: GpuWatch | null = null;
/** The sweep of orphaned containers, once per process, before its first container. */
let swept: Promise<unknown> | null = null;

class DockerJobContainer implements JobContainer {
  readonly workDir: string;
  /** sha256 of every file copied in, by name: what "changed" is measured against. */
  private manifest = new Map<string, string>();
  private destroyed = false;
  /** What the card's watchdog said about it: its notes, and whether any act was for what the job did (./gpuwatch.ts). */
  readonly verdict = new WatchVerdict();
  /** What the host did to the container on its own (the card's watchdog), for the caller's messages. */
  get notes(): readonly string[] { return this.verdict.notes; }
  /** The watchdog ended or killed this container's work for a cause not provable against the job (a record only). */
  get hostCaused(): boolean { return this.verdict.hostCaused; }
  /** Docker's container id. */
  get hostId(): string { return this.id; }
  lease: ChildProcess | null = null;

  constructor(readonly jobId: string, readonly name: string, readonly limits: ContainerLimits, private cfg: HostConfig, private env: [string, string][], readonly id: string = '') {
    this.workDir = cfg.workDir;
  }

  private async running(): Promise<boolean> {
    const r = await docker(['inspect', '-f', '{{.State.Running}}', this.name], { timeoutMs: 30_000 });
    return r.code === 0 && r.stdout.toString().trim() === 'true';
  }

  private async gone(what: string, stderr = ''): Promise<HostError> {
    const why = this.destroyed ? 'it was destroyed' : 'it is no longer running (its total time limit, a crash, or destroy)';
    return new HostError('gone', `${what}: the job's container ${this.name} is gone; ${why}.${stderr ? ` docker said: ${stderr.trim().slice(0, 300)}` : ''}`);
  }

  /** Kills every process the job's user has in the container (all but process 1). False if it could not. */
  private async killAll(): Promise<boolean> {
    // kill(-1) as the job's user reaches every process of that user and nothing else (not the caller, not init,
    // not the timer, which runs as another user). dash's own `kill` takes `-9 -1`, not `-s KILL -1`.
    const kill = () => docker(['exec', '-u', this.cfg.user, this.name, 'sh', '-c', 'kill -9 -1 2>/dev/null; exit 0'], { timeoutMs: 30_000 });
    if ((await kill()).code === 0) return true;
    // The job may hold every process slot, so the kill itself cannot start: lend the container a few slots
    // for the kill, then put the limit back.
    if (!(await this.running())) return false;
    const up = await docker(['update', '--pids-limit', String(this.limits.pids + 32), this.name], { timeoutMs: 30_000 });
    try {
      return up.code === 0 && (await kill()).code === 0;
    } finally {
      if (up.code === 0) await docker(['update', '--pids-limit', String(this.limits.pids), this.name], { timeoutMs: 30_000 });
    }
  }

  async copyIn(files: FileSet): Promise<void> {
    if (!(files instanceof Map)) throw new HostError('bad-input', 'copyIn takes a Map of name to Buffer');
    for (const [name, data] of files) {
      if (!Buffer.isBuffer(data)) throw new HostError('bad-input', `${name}: content must be a Buffer`);
      assertNoSecrets([[`the file ${name} copied in`, data.toString('latin1')], [`a file name copied in`, name]]);
    }
    const archive = packTar(files);
    const r = await docker(['exec', '-i', '-u', this.cfg.user, this.name, 'tar', '-x', '-f', '-', '-C', this.workDir, '--no-same-owner', '--no-same-permissions', '-m'], { input: archive, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) {
      if (!(await this.running())) throw await this.gone('copyIn', r.stderr.toString());
      throw new HostError('copy-in-failed', `copying ${files.size} files into ${this.workDir} failed: ${r.stderr.toString().trim().slice(0, 500)}`);
    }
    for (const [name, data] of files) this.manifest.set(name.replace(/^(\.\/)+/, ''), sha(data));
  }

  async run(argv: string[], opts: RunOptions): Promise<RunResult> {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string' || a.includes('\0'))) throw new HostError('bad-input', 'run takes a non-empty array of strings');
    if (!opts || !(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)) throw new HostError('bad-input', 'run needs a time limit (timeoutMs)');
    const env = assertSafeEnv(opts.env, 'run env');
    assertNoSecrets(argv.map((a, i) => [`argument ${i} of the command`, a]));
    if (typeof opts.stdin === 'string') assertNoSecrets([['the command\'s input', opts.stdin]]);
    else if (opts.stdin) assertNoSecrets([['the command\'s input', opts.stdin.toString('latin1')]]);
    const cwd = opts.cwd ?? this.workDir;
    if (!cwd.startsWith('/')) throw new HostError('bad-input', 'cwd must be absolute');
    const args = ['exec', ...(opts.stdin !== undefined ? ['-i'] : []), '-u', this.cfg.user, '-w', cwd, ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]), this.name, ...argv];
    const r = await docker(args, {
      input: opts.stdin === undefined ? undefined : Buffer.from(opts.stdin),
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxOutputBytes,
      // The time limit: every process the job has in the container is killed, including any that left the
      // command's process group (setsid, double fork). If even that cannot run (no free process slot), the
      // container is destroyed: the control plane does not leave code it cannot stop.
      onTimeout: async () => { if (!(await this.killAll())) await this.destroy(); },
    });
    if (r.timedOut) {
      return { exitCode: null, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: true, outputTruncated: r.truncated, durationMs: r.durationMs };
    }
    // a non-zero exit may be the command's own, or docker's because the container is gone: ask which
    if (r.code !== 0 && !(await this.running())) throw await this.gone('run', r.stderr.toString());
    return { exitCode: r.code, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: false, outputTruncated: r.truncated, durationMs: r.durationMs };
  }

  /**
   * Streams the work folder out as tar and hands each regular file's bytes to the sink `makeSink` returns,
   * never holding the archive. The reader (./tar.ts) checks every entry, and every limit against the size the
   * entry declares before its bytes are read; past one, the stream is cut at once (the docker client is
   * killed) and nothing more is read. Sockets, which tar leaves out, are returned by name.
   */
  private async streamOut(opts: CopyOutOptions, makeSink: (name: string, size: number) => EntrySink): Promise<{ names: ReadonlySet<string>; skipped: string[] }> {
    if (opts.stopProcesses !== false && !(await this.killAll())) {
      if (!(await this.running())) throw await this.gone('copyOut');
      throw new HostError('copy-out-failed', 'could not stop the job\'s processes before copying out');
    }
    const parser = new StrictTarStream(copyOutLimits(this.cfg, this.limits), makeSink);
    // GNU tar inside the container, as the job's user, over the work folder only. It records links as links
    // (which the reader refuses) and opens what it reads relative to the folder it is in, without following
    // links, so a link swapped in while it reads is either recorded as a link or not read through (measured:
    // tests/req-tech-41.spec.ts). Even if it were read through, it could only reach a file the job itself
    // can read inside its own container; what reaches the control plane is still checked here.
    const r = await dockerStream(['exec', '-u', this.cfg.user, '-w', this.workDir, this.name, 'tar', '-c', '-f', '-', '--format=posix', '--numeric-owner', '--no-xattrs', '--no-acls', '--no-selinux', '.'],
      (chunk) => parser.push(chunk), { timeoutMs: 10 * 60_000 });
    if (r.error) throw r.error;
    if (r.timedOut) throw new HostError('copy-out-failed', 'reading the work folder took more than 10 minutes');
    if (r.code !== 0) {
      if (!(await this.running())) throw await this.gone('copyOut', r.stderr);
      throw new HostError('copy-out-failed', `reading the work folder failed: ${r.stderr.trim().slice(0, 500)}`);
    }
    parser.finish();
    const skipped = [...r.stderr.matchAll(/^tar: \.\/(.+): socket ignored$/gm)].map((m) => m[1]).sort();
    return { names: parser.fileNames, skipped };
  }

  async copyOut(opts: CopyOutOptions = {}): Promise<CopyOutResult> {
    const changed: FileSet = new Map();
    // Each file is read into one buffer of its declared size (already checked against the limits) and kept
    // only if it changed: the control plane holds at most the changed files plus the one being read, which is
    // never more than the copy-out total (the work folder's size by default).
    const { names, skipped } = await this.streamOut(opts, (name, size) => {
      const buf = Buffer.allocUnsafe(size);
      const h = crypto.createHash('sha256');
      let at = 0;
      return {
        write: (c) => { c.copy(buf, at); at += c.length; h.update(c); },
        end: () => { if (this.manifest.get(name) !== h.digest('hex')) changed.set(name, buf); },
      };
    });
    const deleted = [...this.manifest.keys()].filter((n) => !names.has(n)).sort();
    return { changed, deleted, skipped };
  }

  async copyOutTo(dest: string, opts: CopyOutOptions = {}): Promise<CopyOutToResult> {
    const root = realDestination(dest);
    const changed = new Map<string, SavedFile>();
    const written: string[] = [];
    let openFd: number | null = null;
    try {
      const { names, skipped } = await this.streamOut(opts, (name) => {
        const fd = openSafeFile(root, name);
        openFd = fd;
        const file = path.join(root, name);
        written.push(file);
        const h = crypto.createHash('sha256');
        let size = 0;
        return {
          write: (c) => { let off = 0; while (off < c.length) off += fs.writeSync(fd, c, off, c.length - off); h.update(c); size += c.length; },
          end: () => {
            fs.closeSync(fd); openFd = null;
            const sha256 = h.digest('hex');
            if (this.manifest.get(name) === sha256) { fs.rmSync(file, { force: true }); written.pop(); }
            else changed.set(name, { path: file, size, sha256 });
          },
        };
      });
      const deleted = [...this.manifest.keys()].filter((n) => !names.has(n)).sort();
      return { changed, deleted, skipped };
    } catch (e) {
      if (openFd !== null) { try { fs.closeSync(openFd); } catch { /* already closed */ } }
      for (const f of written) fs.rmSync(f, { force: true });
      throw e;
    }
  }

  private removal: Promise<void> | null = null;

  /**
   * Removes the container. Calls made while a removal is under way wait for that same removal: Docker answers a
   * second `rm -f` at once ("removal ... already in progress") while the first is still removing, so a second call
   * of its own returned with the container still there (found 2026-12-04: the check stage destroys the agent's
   * container on abort and again in its clean-up, at once). Returns once Docker no longer knows the container, or
   * after about 60 s of trying (best effort; --rm and the time limit remain).
   */
  destroy(): Promise<void> {
    this.destroyed = true;
    if (this.id) gpuWatch?.remove(this.id);
    this.removal ??= (async () => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        try { await docker(['rm', '-f', '-v', this.name], { timeoutMs: 60_000 }); } catch { /* best effort */ }
        const r = await docker(['inspect', '-f', '{{.Id}}', this.name], { timeoutMs: 30_000 }).catch(() => null);
        if (!r || r.code !== 0 || Date.now() > deadline) return;
        await new Promise((res) => setTimeout(res, 200));
      }
    })();
    return this.removal;
  }
}

/**
 * Refuses to start from an image whose own settings carry a credential (REQ-TECH-42): its configured
 * environment (by name and by value), labels, entrypoint, command, working folder and user, and the build
 * history Docker keeps (each step's command line, which shows ENV, ARG and RUN lines with their values).
 *
 * What this does NOT check: the files in the image's layers. A key written into a file by a build step
 * (COPY .env, a RUN that downloads one) is invisible to the settings and, when the step's command line does
 * not show it, to the history too. Keeping such files out is the build's job (worker/Dockerfile copies only
 * the engine, the worker and the package files); a scan of the built image's files belongs with the image's
 * own test (tests/req-tech-44.spec.ts), see ./index.ts.
 */
export async function checkImage(image: string): Promise<void> {
  const r = await docker(['image', 'inspect', image], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new HostError('start-failed', `the image ${image} is not available locally (it is never pulled at start): ${r.stderr.toString().trim().slice(0, 300)}`);
  let cfg: { Env?: string[] | null; Labels?: Record<string, string> | null; Entrypoint?: string[] | null; Cmd?: string[] | null; WorkingDir?: string; User?: string };
  try { cfg = JSON.parse(r.stdout.toString())[0]?.Config ?? {}; } catch { throw new HostError('start-failed', `cannot read the settings of the image ${image}`); }
  const items: [string, string][] = [];
  for (const e of cfg.Env ?? []) {
    const eq = e.indexOf('=');
    const name = eq < 0 ? e : e.slice(0, eq), value = eq < 0 ? '' : e.slice(eq + 1);
    if (SECRET_NAME.test(name) && value.length > 0) throw new HostError('secret-refused', `the image ${image} sets ${name}, named like a credential, in its own environment; a job's container gets no credential (REQ-TECH-42)`);
    items.push([`the image's environment variable ${name}`, value]);
  }
  for (const [k, v] of Object.entries(cfg.Labels ?? {})) items.push([`the image's label ${k}`, `${k}=${v}`]);
  items.push([`the image's entrypoint`, (cfg.Entrypoint ?? []).join(' ')], [`the image's command`, (cfg.Cmd ?? []).join(' ')], [`the image's working folder`, cfg.WorkingDir ?? ''], [`the image's user`, cfg.User ?? '']);
  const h = await docker(['history', '--no-trunc', '--format', '{{.CreatedBy}}', image], { timeoutMs: 60_000 });
  if (h.code !== 0) throw new HostError('start-failed', `cannot read the build history of the image ${image}`);
  h.stdout.toString().split('\n').forEach((line, i) => {
    items.push([`step ${i} of the image's build history`, line]);
    for (const m of line.matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g)) {
      if (SECRET_NAME.test(m[1]) && m[2].length >= 8) throw new HostError('secret-refused', `step ${i} of the image ${image}'s build history sets ${m[1]}, named like a credential; a job's container gets no credential (REQ-TECH-42)`);
    }
  });
  assertNoSecrets(items.map(([where, text]) => [`${where} (image ${image})`, text]));
}

/** What `docker run --gpus` says when the card or the NVIDIA runtime is missing (measured, and Docker's own wording). */
const GPU_START_ERROR = /nvidia|could not select device driver|unknown device|gpu|cdi device/i;

/** The Docker daemon must have NVIDIA's container runtime for `--gpus` to give a container the card. */
export async function checkGpuRuntime(): Promise<void> {
  const r = await docker(['info', '--format', '{{json .Runtimes}}'], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new HostError('host-unavailable', `cannot ask the Docker daemon for its runtimes: ${r.stderr.toString().trim().slice(0, 300)}`);
  if (!/"nvidia"/.test(r.stdout.toString())) throw new HostError('gpu-unavailable', 'this Docker daemon has no NVIDIA container runtime (NVIDIA Container Toolkit), so no container can be given the graphics card; a container with the card is never started without it');
}

/**
 * The index of the card a container with `gpu` gets, on a machine with `cards` cards: the one named, or with `all` (the
 * default) the only one. `all` on a machine with several cards is refused (`bad-input`): the watchdog judges each
 * container on the card it was given, and lib/render allows one render per card (B2 fault 1 and mutant L2 of
 * docs/verification/web-and-fixes-2026-12-05.md). An index the machine does not have: `gpu-unavailable`.
 */
export function gpuCard(devices: string | undefined, cards: number): number {
  const d = (devices ?? 'all').trim() || 'all';
  if (d === 'all') {
    if (cards > 1) throw new HostError('bad-input', `gpu devices "all" (RENDER_GPU_DEVICES) on a machine with ${cards} graphics cards: name one card's index, so each render has a card of its own and the watchdog judges it on that card`);
    return 0;
  }
  if (!/^\d{1,2}$/.test(d)) throw new HostError('bad-input', `gpu devices must be "all" or one card's index, not ${JSON.stringify(d)}`);
  const i = Number(d);
  if (i >= cards) throw new HostError('gpu-unavailable', `graphics card ${i} is not available on this machine (it has ${cards}); a container with the card is never started without it`);
  return i;
}

export class DockerHost implements WorkerHost {
  readonly kind = 'docker-local';
  /** Every container on the machine shares its cards: one render per card is lib/render's (slots and card locks). */
  readonly cardPerContainer = false;

  async start(opts: StartOptions): Promise<JobContainer> {
    if (opts?.stage !== undefined && (typeof opts.stage !== 'string' || !STAGE_NAME.test(opts.stage))) throw new HostError('bad-input', `a stage name is lower-case letters and _, not ${JSON.stringify(opts.stage)}`);
    let cfg: HostConfig;
    try { cfg = hostConfig(process.env, opts?.stage); } catch (e) { throw new HostError('bad-input', (e as Error).message); }
    if (!opts || typeof opts.jobId !== 'string' || !JOB_ID.test(opts.jobId)) throw new HostError('bad-input', 'jobId must be 1 to 64 letters, digits, - or _');
    if (opts.allowList && opts.allowList.length > 0) {
      throw new HostError('allow-list-unsupported', `the local Docker host runs every job container with no network at all and cannot enforce an allow-list (${opts.allowList.length} entr${opts.allowList.length === 1 ? 'y' : 'ies'} given); use a host that enforces one, or pass none`);
    }
    const limits: ContainerLimits = { ...cfg.limits, ...(opts.limits ?? {}) };
    try { assertValidLimits(limits); } catch (e) { throw new HostError('bad-input', (e as Error).message); }
    const env = assertSafeEnv(opts.env, 'start env');
    if (env.some(([k]) => k === 'HOME')) throw new HostError('bad-input', 'HOME is set by the host');
    const image = opts.image ?? cfg.image;
    if (!IMAGE.test(image)) throw new HostError('bad-input', `not an image reference: ${JSON.stringify(image)}`);
    const prefix = opts.namePrefix ?? 'vf-job-';
    if (!NAME_PREFIX.test(prefix)) throw new HostError('bad-input', `bad name prefix ${JSON.stringify(prefix)}`);
    const name = `${prefix}${opts.jobId}-${crypto.randomBytes(4).toString('hex')}`;
    if (opts.gpu !== undefined && (opts.gpu === null || typeof opts.gpu !== 'object')) throw new HostError('bad-input', 'gpu is { devices?: "all" | "<index>" } or absent');
    const args = startArgs(name, opts.jobId, image, limits, cfg, env, opts.stage, opts.gpu, ownerId());
    assertNoSecrets(args.map((a, i) => [`docker run argument ${i}`, a]));
    const watchCfg = opts.gpu ? gpuWatchConfig(process.env) : null;

    const v = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30_000 });
    if (v.code !== 0 || !v.stdout.toString().trim()) throw new HostError('host-unavailable', `the Docker daemon does not answer: ${v.stderr.toString().trim().slice(0, 300)}`);
    swept ??= sweepOrphans().catch(() => []);
    await swept;
    let card: number | undefined;
    if (opts.gpu) {
      await checkGpuRuntime();
      // the card's memory must be readable, or it cannot be bounded (./gpuwatch.ts): no container with the card without it
      const free = await cardsFreeMb(clientEnv());
      if (!free) throw new HostError('gpu-unavailable', 'the graphics card\'s memory cannot be read on this machine (nvidia-smi), so a container\'s use of it could not be bounded; a container with the card is never started without that');
      // the watchdog judges a container on the card it was given: `all` is refused on a machine with several (B2 fault 1)
      card = gpuCard(opts.gpu.devices, free.length);
    }
    await checkImage(image);
    const r = await docker(args, { timeoutMs: 120_000 });
    if (r.code !== 0) {
      await docker(['rm', '-f', '-v', name], { timeoutMs: 60_000 }).catch(() => undefined);
      const said = r.stderr.toString().trim().slice(0, 500);
      if (opts.gpu && GPU_START_ERROR.test(said)) throw new HostError('gpu-unavailable', `the graphics card asked for (${args[args.indexOf('--gpus') + 1]}) is not available on this machine; a container with the card is never started without it. docker said: ${said}`);
      throw new HostError('start-failed', `docker run failed: ${said}`);
    }
    const c = new DockerJobContainer(opts.jobId, name, limits, cfg, env, r.stdout.toString().trim());
    try {
      c.lease = await startLease(name);
    } catch (e) {
      await c.destroy();
      throw e;
    }
    if (watchCfg) {
      gpuWatch ??= new GpuWatch(clientEnv());
      gpuWatch.add({ id: c.id, name, user: cfg.user, cfg: watchCfg, card, note: (t, atFault) => c.verdict.note(t, atFault), destroy: () => c.destroy() });
    }
    return c;
  }
}
