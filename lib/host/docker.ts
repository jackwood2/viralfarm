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
//   --tmpfs <work folder>     the work folder: empty at start, size-limited, owned by the job's user, mode
//                             0700, nosuid, nodev, noexec (node runs scripts without the exec bit; nothing
//                             the job writes can be run as a program).
//   --tmpfs /tmp, --shm-size  the smallest relaxation rendering needs: Chromium writes its profile to the
//                             temporary folder and passes frames between its processes through /dev/shm
//                             (Docker's default 64 MiB is too small for 1080 x 1920 frames). Both are
//                             size-limited, nosuid, nodev, noexec, and die with the container.
//   -e HOME=/tmp              the user's home in the image is read-only; fontconfig and Chromium write caches.
//   --ulimit core=0           no core dumps (they could hold anything the process held).
//   --hostname job            the control plane's host name is not leaked.
//   sleep <maxSeconds>        the main process: when the total time is up it ends, the container stops, every
//                             process in it dies and --rm deletes it, whether or not the control plane is alive.
//
// Chromium: the render runs with `--no-sandbox` (engine/tools/page.mjs). Its own sandbox cannot start here:
// it needs either user namespaces (blocked by Docker's default seccomp profile, and `unshare -U` fails in
// the container) or its set-user-id helper (not set-user-id in the image, and no-new-privileges forbids it).
// Turning either on would mean loosening the container, which is the actual security boundary; it is not done.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { assertValidLimits, hostConfig, type HostConfig } from './config';
import { assertNoSecrets, assertSafeEnv } from './secrets';
import { packTar, unpackTarStrict } from './tar';
import {
  HostError, type ContainerLimits, type CopyOutOptions, type CopyOutResult, type FileSet, type JobContainer,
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
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_PREFIX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/;
const IMAGE = /^[a-z0-9][a-z0-9._\/:@-]{0,254}$/;

/** The `docker run` arguments for a job's container. Exported so a test can read exactly what is passed. */
export function startArgs(name: string, jobId: string, image: string, limits: ContainerLimits, cfg: HostConfig, env: [string, string][]): string[] {
  const [uid, gid] = cfg.user.split(':');
  const fsOpts = 'rw,nosuid,nodev,noexec';
  return [
    'run', '-d', '--rm', '--name', name,
    '--label', 'viralfarm.role=job-container', '--label', `viralfarm.job=${jobId}`,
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
    '--tmpfs', `${cfg.workDir}:${fsOpts},size=${limits.workDiskMb}m,mode=0700,uid=${uid},gid=${gid}`,
    '--tmpfs', `/tmp:${fsOpts},size=${limits.tmpDiskMb}m,mode=1777`,
    '--ulimit', 'core=0',
    '--hostname', 'job',
    '--workdir', cfg.workDir,
    '-e', 'HOME=/tmp',
    ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '--entrypoint', 'sleep',
    image, String(limits.maxSeconds),
  ];
}

class DockerJobContainer implements JobContainer {
  readonly workDir: string;
  /** sha256 of every file copied in, by name: what "changed" is measured against. */
  private manifest = new Map<string, string>();
  private destroyed = false;

  constructor(readonly jobId: string, readonly name: string, readonly limits: ContainerLimits, private cfg: HostConfig, private env: [string, string][]) {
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

  async copyOut(opts: CopyOutOptions = {}): Promise<CopyOutResult> {
    if (opts.stopProcesses !== false && !(await this.killAll())) {
      if (!(await this.running())) throw await this.gone('copyOut');
      throw new HostError('copy-out-failed', 'could not stop the job\'s processes before copying out');
    }
    const max = hostConfig().copyOutMaxBytes;
    // tar does not follow links (it records them as links, which the reader then refuses) and runs as the
    // job's user, inside the container, over the work folder only.
    const r = await docker(['exec', '-u', this.cfg.user, '-w', this.workDir, this.name, 'tar', '-c', '-f', '-', '--format=posix', '--numeric-owner', '--no-xattrs', '--no-acls', '--no-selinux', '.'], {
      timeoutMs: 10 * 60_000, maxBytes: Math.ceil(max * 1.05) + 16 * 1024 * 1024, abortOnOverflow: true,
    });
    if (r.truncated) throw new HostError('copy-out-too-large', `the work folder holds more than about ${max} bytes (JOB_COPY_OUT_MAX_MB)`);
    if (r.code !== 0) {
      if (!(await this.running())) throw await this.gone('copyOut', r.stderr.toString());
      throw new HostError('copy-out-failed', `reading the work folder failed: ${r.stderr.toString().trim().slice(0, 500)}`);
    }
    const files = unpackTarStrict(r.stdout, max);
    const changed: FileSet = new Map();
    for (const [name, data] of files) if (this.manifest.get(name) !== sha(data)) changed.set(name, data);
    const deleted = [...this.manifest.keys()].filter((n) => !files.has(n)).sort();
    return { changed, deleted };
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    try { await docker(['rm', '-f', '-v', this.name], { timeoutMs: 60_000 }); } catch { /* best effort; --rm and the time limit remain */ }
  }
}

export class DockerHost implements WorkerHost {
  readonly kind = 'docker-local';

  async start(opts: StartOptions): Promise<JobContainer> {
    const cfg = hostConfig();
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
    const args = startArgs(name, opts.jobId, image, limits, cfg, env);
    assertNoSecrets(args.map((a, i) => [`docker run argument ${i}`, a]));

    const v = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30_000 });
    if (v.code !== 0 || !v.stdout.toString().trim()) throw new HostError('host-unavailable', `the Docker daemon does not answer: ${v.stderr.toString().trim().slice(0, 300)}`);
    const r = await docker(args, { timeoutMs: 120_000 });
    if (r.code !== 0) {
      await docker(['rm', '-f', '-v', name], { timeoutMs: 60_000 }).catch(() => undefined);
      throw new HostError('start-failed', `docker run failed: ${r.stderr.toString().trim().slice(0, 500)}`);
    }
    return new DockerJobContainer(opts.jobId, name, limits, cfg, env);
  }
}
