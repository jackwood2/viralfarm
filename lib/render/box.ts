// Where a film is rendered: a "box" with a work folder the render's commands run in. Two kinds, one interface:
//
//   SandboxBox   the per-job container through lib/host (REQ-TECH-41 to 43): the worker image, its software renderer
//                (SwiftShader), no network, a user without rights, limits; files go in and out through the host. In
//                RENDER_MODE=sandbox-gpu the same container with the graphics card given to it (lib/host's `gpu`)
//                and the GPU worker image (worker/Dockerfile.gpu).
//   LocalBox     TEST-ONLY (RENDER_MODE=local-gpu-test-only): a folder under the repository's tmp/ on THIS machine and
//                commands run here, with the system Chrome on the graphics card. NO SANDBOX: the film is code an agent
//                wrote, and it runs in a browser on this machine with this user's rights (the engine's page fence
//                still applies; nothing else does).
//
// Commands are written for the image's layout: the repository at /app (the engine's page serves /app). LocalBox maps
// /app to this repository: in the working folder, in arguments, and in a script handed on standard input (the
// driver's and lib/pipeline's probe's `import ... from '/app/...'`).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContainerLimits, GpuOptions, JobContainer, RunOptions, RunResult, WorkerHost } from '../host';

/** The repository's root on this machine (lib/render/ is two levels down). */
export const REPO_ROOT = path.resolve(path.dirname(typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url)), '..', '..');
/** The repository's root inside the worker image. */
export const IMAGE_ROOT = '/app';

export interface CollectedFile { path: string; size: number; sha256: string }

export interface RenderBox {
  /** The work folder as the render's commands see it (absolute). */
  readonly workDir: string;
  /** The work folder's URL path on the engine's page server (the work folder relative to the served root). */
  readonly urlRoot: string;
  readonly unsandboxed: boolean;
  /** The JobContainer-shaped view lib/pipeline's probe takes (only `run` and `workDir` are used). */
  readonly asContainer: Pick<JobContainer, 'run' | 'workDir'>;
  copyIn(files: Map<string, Buffer>): Promise<void>;
  run(argv: string[], opts: RunOptions): Promise<RunResult>;
  /** Copies the named work-folder files out to `dest` (a folder on the control plane), stopping every process first. */
  collect(names: string[], dest: string): Promise<Map<string, CollectedFile>>;
  /** Ends everything running in the box and removes it. Safe to call twice. */
  destroy(): Promise<void>;
  /** What the host did to the box on its own (lib/host's graphics card watchdog), for the render's message. */
  readonly notes?: readonly string[];
  /** The host stopped the box's work for a cause not provable against the film (lib/host's JobContainer.hostCaused): a record of the cause, not a reason to give credits back. */
  readonly hostCaused?: boolean;
}

// ---------------------------------------------------------------------------------------------
// The sandbox: a job container
// ---------------------------------------------------------------------------------------------

export class SandboxBox implements RenderBox {
  readonly unsandboxed = false;
  readonly workDir: string;
  readonly urlRoot: string;
  readonly asContainer: Pick<JobContainer, 'run' | 'workDir'>;
  private constructor(private readonly c: JobContainer) {
    this.workDir = c.workDir;
    if (!c.workDir.startsWith(`${IMAGE_ROOT}/`)) throw new Error(`the work folder ${c.workDir} is not under ${IMAGE_ROOT}, where the engine's page serves files from`);
    this.urlRoot = c.workDir.slice(IMAGE_ROOT.length);
    this.asContainer = c;
  }
  static async start(host: WorkerHost, o: { jobId: string; namePrefix: string; image?: string; env?: Record<string, string>; limits?: Partial<ContainerLimits>; gpu?: GpuOptions }): Promise<SandboxBox> {
    const c = await host.start({ jobId: o.jobId, namePrefix: o.namePrefix, stage: 'render', ...(o.image ? { image: o.image } : {}), ...(o.env ? { env: o.env } : {}), ...(o.limits ? { limits: o.limits } : {}), ...(o.gpu ? { gpu: o.gpu } : {}) });
    try { return new SandboxBox(c); } catch (e) { await c.destroy(); throw e; }
  }
  get name(): string { return this.c.name; }
  /** The host's own id for the container (its record's key at the provider); its name when the host gives none. */
  get hostId(): string { return this.c.hostId || this.c.name; }
  /** What the container was started with. */
  get limits(): ContainerLimits { return this.c.limits; }
  get notes(): readonly string[] { return this.c.notes ?? []; }
  get hostCaused(): boolean { return this.c.hostCaused === true; }
  copyIn(files: Map<string, Buffer>) { return this.c.copyIn(files); }
  run(argv: string[], opts: RunOptions) { return this.c.run(argv, opts); }
  async collect(names: string[], dest: string): Promise<Map<string, CollectedFile>> {
    const r = await this.c.copyOutTo(dest, { stopProcesses: true });
    const out = new Map<string, CollectedFile>();
    for (const [n, f] of r.changed) {
      if (names.includes(n)) out.set(n, { path: f.path, size: f.size, sha256: f.sha256 });
      else fs.rmSync(f.path, { force: true });
    }
    return out;
  }
  destroy() { return this.c.destroy(); }
}

// ---------------------------------------------------------------------------------------------
// TEST-ONLY: this machine, no sandbox
// ---------------------------------------------------------------------------------------------

/** The environment a local render's process gets: no key, no setting of the control plane's but these. */
const LOCAL_PASS = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

const sha256File = (f: string) => {
  const h = crypto.createHash('sha256'), fd = fs.openSync(f, 'r'), buf = Buffer.alloc(1 << 20);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
};

export class LocalBox implements RenderBox {
  readonly unsandboxed = true;
  readonly workDir: string;
  readonly urlRoot: string;
  readonly asContainer: Pick<JobContainer, 'run' | 'workDir'>;
  private readonly home: string;
  private readonly live = new Set<number>();
  private destroyed = false;

  constructor(id: string, private readonly env: Record<string, string> = {}) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('a local box id is letters, digits, - and _');
    const rel = path.posix.join('tmp', 'render-local', id);
    this.workDir = path.join(REPO_ROOT, ...rel.split('/'));
    this.urlRoot = `/${rel}`;
    fs.rmSync(this.workDir, { recursive: true, force: true });
    fs.mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
    this.home = fs.mkdtempSync(path.join(path.dirname(this.workDir), `${id}-home-`));
    this.asContainer = { workDir: this.workDir, run: (a, o) => this.run(a, o) };
  }

  /** /app paths of the image's layout, as this machine has them. */
  private map(s: string): string {
    return s.split(`'${IMAGE_ROOT}/`).join(`'${REPO_ROOT}/`).split(`"${IMAGE_ROOT}/`).join(`"${REPO_ROOT}/`);
  }
  private mapPath(p: string): string { return p === IMAGE_ROOT ? REPO_ROOT : p.startsWith(`${IMAGE_ROOT}/`) ? path.join(REPO_ROOT, p.slice(IMAGE_ROOT.length + 1)) : p; }

  async copyIn(files: Map<string, Buffer>): Promise<void> {
    if (this.destroyed) throw new Error('the local box is destroyed');
    for (const [name, data] of files) {
      const parts = name.split('/').filter((x) => x && x !== '.');
      if (!parts.length || parts.includes('..') || name.startsWith('/')) throw new Error(`bad file name ${name}`);
      const full = path.join(this.workDir, ...parts);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, { flag: 'w', mode: 0o600 });
    }
  }

  run(argv: string[], opts: RunOptions): Promise<RunResult> {
    if (this.destroyed) return Promise.reject(new Error('the local box is destroyed'));
    const t0 = Date.now();
    const cmd = argv[0] === 'node' ? process.execPath : argv[0];
    const args = argv.slice(1).map((a) => this.mapPath(a));
    const env: Record<string, string> = { HOME: this.home, ENGINE_BROWSER: 'chrome' };
    for (const k of LOCAL_PASS) if (process.env[k] !== undefined) env[k] = process.env[k]!;
    Object.assign(env, this.env, opts.env ?? {});
    const max = opts.maxOutputBytes ?? 16 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      // its own process group, so a stop reaches every process it starts (Chrome is started by Playwright in a
      // process group of its own and exits when its pipe to this process closes)
      const p = spawn(cmd, args, { cwd: this.mapPath(opts.cwd ?? this.workDir), env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      if (p.pid) this.live.add(p.pid);
      let out = '', err = '', truncated = false, timedOut = false;
      const take = (which: 'out' | 'err') => (b: Buffer) => {
        const cur = which === 'out' ? out : err;
        if (cur.length + b.length > max) { truncated = true; return; }
        if (which === 'out') out += b.toString(); else err += b.toString();
      };
      p.stdout.on('data', take('out'));
      p.stderr.on('data', take('err'));
      const timer = setTimeout(() => { timedOut = true; this.killGroup(p.pid); }, opts.timeoutMs);
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (p.pid) this.live.delete(p.pid);
        resolve({ exitCode: timedOut ? null : code, stdout: out, stderr: err, timedOut, outputTruncated: truncated, durationMs: Date.now() - t0 });
      });
      p.stdin.on('error', () => {});
      if (opts.stdin !== undefined) p.stdin.end(typeof opts.stdin === 'string' ? this.map(opts.stdin) : opts.stdin); else p.stdin.end();
    });
  }

  private killGroup(pid: number | undefined) {
    if (!pid) return;
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  async collect(names: string[], dest: string): Promise<Map<string, CollectedFile>> {
    for (const pid of [...this.live]) this.killGroup(pid);
    const out = new Map<string, CollectedFile>();
    for (const n of names) {
      const src = path.join(this.workDir, ...n.split('/'));
      let st: fs.Stats;
      try { st = fs.lstatSync(src); } catch { continue; }
      if (!st.isFile()) continue;
      const to = path.join(dest, ...n.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(src, to);
      out.set(n, { path: to, size: fs.statSync(to).size, sha256: sha256File(to) });
    }
    return out;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    for (const pid of [...this.live]) this.killGroup(pid);
    fs.rmSync(this.workDir, { recursive: true, force: true });
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}
