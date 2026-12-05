// The worker host on Modal Sandboxes (REQ-TECH-89; DECISIONS-PENDING 89): the same JobContainer as ./docker.ts, for the
// render container (a T4) and the processor-only command container. Chosen by JOB_HOST=modal (./select.ts); Docker
// stays the default. What each of lib/host's guarantees (./index.ts) becomes here, and what Modal cannot give, is the
// table in ./README.md. The measurements behind it: docs/research/modal-probe-2026-12-04.md and
// docs/research/modal-function-probe-2026-12-05.md; Modal's own words: docs/evidence/modal-sandboxes.md.
//
// How it is built:
//   - One Sandbox per container, from an image pinned by its Modal id (MODAL_IMAGE_ID for the processor-only image built
//     from worker/Dockerfile, MODAL_GPU_IMAGE_ID for the one from worker/Dockerfile.gpu; tools/modal/build-image.sh). The
//     Docker tag a caller passes (`image`) selects nothing on Modal: the pinned id of the kind asked for (with or without
//     the card) is used, so a tag can never pull an unknown image.
//   - cpu = cpuLimit and memoryMiB = memoryLimitMiB (Modal bills max(request, use), so a container's cost is bounded by
//     its lifetime x its request), `blockNetwork: true` always, a hard lifetime (`timeoutMs` = maxSeconds), HOME=/tmp
//     and only the variables passed (after the credential guard, ./secrets.ts).
//   - Modal runs every command as root. Every command of the job is wrapped: `prlimit` (processes, file size, no core
//     file) then `setpriv` to the job's user (WORKER_USER, 1001:1001) with no capabilities, no bounding set, no groups and
//     no new privileges (measured to hold under gVisor). Only the adapter's own housekeeping (the work folder's creation,
//     the lease) runs as root, never anything the caller passes.
//   - An exec's own timeout leaves its children running (measured), so the adapter keeps its own clock: at a command's
//     limit every process of the job's user is killed (`kill -9 -1` as that user, which cannot reach root's lease), and
//     if that cannot run the Sandbox is terminated. Copy-out kills them first too, as on Docker.
//   - Files go in and out as tar through exec standard input and output, read by the same strict reader as on Docker
//     (./tar.ts): never a link, a special file or a name outside the work folder; every limit checked against what the
//     archive declares before its bytes are read; the stream cut (and the job's processes killed) when one is passed.
//   - A lease, so a Sandbox does not outlive the process that started it: the Sandbox's main process (root) ends it when
//     a file only root can touch has not been touched for MODAL_LEASE_SECONDS; this process touches it every quarter of
//     that. If this process dies, however it dies, the Sandbox ends within the lease (plus 5 s), on any machine. A sweep
//     at the first start terminates at once the Sandboxes whose owner (tag `vf_owner`) was a process on this machine that
//     has ended. Every Sandbox is tagged with its role, owner, job, stage and name (no hostname: a hash of it).
//   - A Sandbox that ends on its own is asked why (Modal's termination reason). Preempted, a platform fault, memory
//     contention on Modal's side, our app stopped, the lease expired (our control plane lost it), or a reason that cannot
//     be read: `hostCaused` (not provable against the job). The job's own memory limit or its lifetime: not host-caused.
//     Either way what ran is charged (DECISIONS-PENDING 72): the cause is recorded and lib/render or lib/commands raises
//     an alert to the team, who may give credits back by hand (REQ-PROD-64).
//   - For REQ-TECH-80 each container reports what it was asked for and when it started and ended (`usage`), and its
//     tags let Modal's own per-Sandbox and per-tag cost be set beside what was charged (tools/modal/costs.mjs).
//
// The npm package `modal` is loaded only when the first Modal container is started (a dynamic import), so nothing that
// uses Docker needs it or Modal's settings. The parts of Modal's API used are behind ModalApi, so the adapter's own
// logic is tested offline against a stand-in (tests/helpers/modal-standin.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertValidLimits, copyOutLimits, hostConfig, STAGE_NAME, type HostConfig } from './config';
import { openSafeFile, realDestination } from './files';
import { assertNoSecrets, assertSafeEnv } from './secrets';
import { packTar, StrictTarStream, type EntrySink } from './tar';
import {
  HostError, type ContainerLimits, type CopyOutOptions, type CopyOutResult, type CopyOutToResult, type FileSet, type JobContainer, type RunOptions,
  type RunResult, type SavedFile, type StartOptions, type WorkerHost,
} from './types';

// ---------------------------------------------------------------------------------------------------------------------
// The parts of Modal's API the adapter uses (the real one below; a stand-in in the tests)
// ---------------------------------------------------------------------------------------------------------------------

export interface SandboxSpec {
  appId: string;
  imageId: string;
  /** Physical cores, request and hard limit. */
  cpu: number;
  /** MiB, request and hard limit. */
  memoryMiB: number;
  /** e.g. `T4`; absent: no card. */
  gpu?: string;
  /** The hard lifetime, a multiple of 1000. */
  timeoutMs: number;
  env: Record<string, string>;
  /** The main process (root): the lease. */
  command: string[];
  tags: Record<string, string>;
  /** Always true: no network at all. */
  blockNetwork: true;
}

/** Why a Sandbox is no longer running, as Modal reports it. */
export interface SandboxState {
  running: boolean;
  /** Modal's termination reason, e.g. `TERMINATION_REASON_PREEMPTED`; null when not known. */
  reason: string | null;
  exitCode: number | null;
  message?: string | null;
}

export interface ExecRef {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  /** Settles once the standard input is written and closed (or could not be). */
  stdinDone: Promise<void>;
  /** The exit code (128 + signal for a signal). Rejects if the Sandbox went away. */
  wait(): Promise<number>;
  /** Stops reading the output streams (the process itself is not stopped: kill it). */
  cancel(): void;
}

export interface SandboxRef {
  readonly id: string;
  exec(argv: string[], o: { stdin?: Buffer; env?: Record<string, string>; workdir?: string }): Promise<ExecRef>;
  terminate(): Promise<void>;
  state(): Promise<SandboxState>;
  tags(): Promise<Record<string, string>>;
  /** Modal's own figure for this Sandbox: cost in USD (decimal string) and by resource; null if not offered. */
  stats?(): Promise<{ cost: string | null; costByResource: Record<string, string> } | null>;
}

export interface ModalApi {
  /** The app's id (created if missing). */
  appId(name: string): Promise<string>;
  /** Refuses (throws) an image id Modal does not know. */
  checkImage(imageId: string): Promise<void>;
  create(spec: SandboxSpec): Promise<SandboxRef>;
  /** Running Sandboxes of an app carrying all of `tags`. */
  list(appId: string, tags: Record<string, string>): AsyncIterable<SandboxRef>;
  fromId(id: string): Promise<SandboxRef>;
  close?(): void;
}

/** An error of Modal's API worth one more try (the network, a deadline, a busy service), as opposed to a refusal. */
export function transient(e: unknown): boolean {
  const err = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = err?.code;
  if (code === 14 || code === 4 || code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED') return true;   // gRPC statuses
  const text = `${String(err?.name ?? '')} ${String(err?.message ?? '')}`;
  return /UNAVAILABLE|DEADLINE_EXCEEDED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|stream removed|RST_STREAM|GOAWAY/i.test(text);
}

/** The npm package `modal` behind ModalApi. Loaded here, on first use only. */
export async function realModalApi(environment?: string): Promise<ModalApi> {
  // the package is ESM and CommonJS; a dynamic import keeps it out of every process that never starts a Modal container
  const m = await import('modal');
  const client = new m.ModalClient();
  const cp = (client as unknown as { cpClient: Record<string, (req: unknown) => Promise<any>> }).cpClient;
  const apps = new Map<string, InstanceType<typeof m.App>>();
  const byId = new Map<string, InstanceType<typeof m.App>>();

  const wrap = (sb: InstanceType<typeof m.Sandbox>): SandboxRef => ({
    id: sb.sandboxId,
    async exec(argv, o) {
      const p = await sb.exec(argv, { mode: 'binary', stdout: 'pipe', stderr: 'pipe', ...(o.env ? { env: o.env } : {}), ...(o.workdir ? { workdir: o.workdir } : {}) });
      // standard input: in pieces of 256 KiB (one request each), then the end; written beside the reading
      const stdinDone = (async () => {
        try {
          const w = p.stdin.getWriter();
          const data = o.stdin ?? Buffer.alloc(0);
          for (let i = 0; i < data.length; i += 256 * 1024) await w.write(new Uint8Array(data.subarray(i, i + 256 * 1024)));
          await w.close();
        } catch { try { await p.closeStdin(); } catch { /* the command may have exited first */ } }
      })();
      const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
      const iter = (s: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> => ({
        async *[Symbol.asyncIterator]() {
          const r = s.getReader();
          readers.push(r);
          for (;;) { const { value, done } = await r.read(); if (done) return; if (value) yield value; }
        },
      });
      return {
        stdout: iter(p.stdout as ReadableStream<Uint8Array>),
        stderr: iter(p.stderr as ReadableStream<Uint8Array>),
        stdinDone,
        wait: () => p.wait(),
        cancel: () => { for (const r of readers) r.cancel().catch(() => undefined); },
      };
    },
    terminate: () => sb.terminate(),
    async state() {
      try {
        const r = await cp.sandboxGetStatus({ sandboxId: sb.sandboxId });
        const s = r?.status;
        if (s) return { running: s.isRunning === true || (!s.isTerminal && !s.terminationReasonStr), reason: s.terminationReasonStr || null, exitCode: s.exitCode ?? null, message: s.message ?? null };
      } catch { /* not offered: the plain poll below */ }
      const code = await sb.poll();
      return { running: code === null, reason: null, exitCode: code };
    },
    tags: () => sb.getTags(),
    async stats() {
      try {
        const r = await cp.sandboxGetStats({ sandboxId: sb.sandboxId });
        return { cost: r?.cost ?? null, costByResource: { ...(r?.costByResource ?? {}) } };
      } catch { return null; }
    },
  });

  return {
    async appId(name) {
      let app = apps.get(name);
      if (!app) { app = await client.apps.fromName(name, { createIfMissing: true, ...(environment ? { environment } : {}) }); apps.set(name, app); byId.set(app.appId, app); }
      return app.appId;
    },
    async checkImage(imageId) { await client.images.fromId(imageId); },
    async create(spec) {
      const app = byId.get(spec.appId);
      if (!app) throw new Error(`app ${spec.appId} was not looked up first`);
      const image = await client.images.fromId(spec.imageId);
      const sb = await client.sandboxes.create(app, image, {
        cpu: spec.cpu, cpuLimit: spec.cpu, memoryMiB: spec.memoryMiB, memoryLimitMiB: spec.memoryMiB,
        ...(spec.gpu ? { gpu: spec.gpu } : {}),
        timeoutMs: spec.timeoutMs, blockNetwork: true, env: spec.env, command: spec.command, tags: spec.tags,
      });
      return wrap(sb);
    },
    async *list(appId, tags) {
      for await (const sb of client.sandboxes.list({ appId, tags, ...(environment ? { environment } : {}) })) yield wrap(sb);
    },
    async fromId(id) { return wrap(await client.sandboxes.fromId(id)); },
    close: () => client.close(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The Modal host's settings (PLACEHOLDERS where a default is given; none is a product decision):
 *   MODAL_APP               the Modal app the Sandboxes belong to (default `viralfarm-jobs`).
 *   MODAL_ENVIRONMENT       Modal's environment (default: the token's own).
 *   MODAL_IMAGE_ID          the processor-only worker image, by id (`im-...`; tools/modal/build-image.sh). Required for a
 *                           container without the card.
 *   MODAL_GPU_IMAGE_ID      the graphics-card worker image (worker/Dockerfile.gpu), by id. Required for one with the card.
 *   MODAL_GPU               the card a `gpu` container gets (default `T4`, the cheapest).
 *   MODAL_LEASE_SECONDS     a Sandbox whose starter has not renewed its lease for this long ends itself (default 120,
 *                           at least 30).
 *   MODAL_CREATE_RETRIES    more tries of a Sandbox's creation after a transient error (default 2).
 *   MODAL_USAGE_LOG         a file on the control plane: one JSON line per container when it ends (what was asked for,
 *                           start and end times, why it ended). Optional.
 * The token is Modal's own MODAL_TOKEN_ID and MODAL_TOKEN_SECRET, read by the npm package; never passed on.
 */
export interface ModalSettings {
  app: string;
  environment: string | null;
  imageId: string | null;
  gpuImageId: string | null;
  gpu: string;
  leaseSeconds: number;
  createRetries: number;
  usageLog: string | null;
}

export const MODAL_IMAGE_ID = /^im-[A-Za-z0-9]{10,64}$/;
const APP_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const GPU_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}(:[1-8])?$/;

export function modalSettings(env: Record<string, string | undefined> = process.env): ModalSettings {
  const s = (k: string) => (env[k] ?? '').trim();
  const int = (k: string, dflt: number, min: number, max: number) => {
    const raw = s(k);
    if (!raw) return dflt;
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`config: ${k} must be a whole number from ${min} to ${max}, not "${raw}"`);
    return Number(raw);
  };
  const app = s('MODAL_APP') || 'viralfarm-jobs';
  if (!APP_NAME.test(app)) throw new Error(`config: MODAL_APP is not an app name: "${app}"`);
  const id = (k: string) => {
    const v = s(k);
    if (!v) return null;
    if (!MODAL_IMAGE_ID.test(v)) throw new Error(`config: ${k} must be a Modal image id (im-...), not "${v}"`);
    return v;
  };
  const gpu = s('MODAL_GPU') || 'T4';
  if (!GPU_NAME.test(gpu)) throw new Error(`config: MODAL_GPU is not a Modal GPU type: "${gpu}"`);
  const usageLog = s('MODAL_USAGE_LOG') || null;
  if (usageLog?.includes('\0')) throw new Error('config: MODAL_USAGE_LOG is not a path');
  return {
    app, environment: s('MODAL_ENVIRONMENT') || null, imageId: id('MODAL_IMAGE_ID'), gpuImageId: id('MODAL_GPU_IMAGE_ID'), gpu,
    leaseSeconds: int('MODAL_LEASE_SECONDS', 120, 30, 3600), createRetries: int('MODAL_CREATE_RETRIES', 2, 0, 5), usageLog,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Owners, tags, the lease
// ---------------------------------------------------------------------------------------------------------------------

/** This machine as an owner: a hash of its name (nothing about the machine or its owner is sent to Modal). */
export function machineTag(): string {
  return crypto.createHash('sha256').update(`viralfarm-owner:${os.hostname()}`).digest('hex').slice(0, 16);
}
function processStart(pid: number): string | null {
  try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { return null; }
}
/** This process as a Sandbox's owner: <machine hash>.<pid>.<start time>. */
export function modalOwner(pid = process.pid): string {
  return `${machineTag()}.${pid}.${processStart(pid) ?? '0'}`;
}
/** True if `owner` names a process on THIS machine that is no longer running (another machine's: never judged here). */
export function modalOwnerGone(owner: string): boolean {
  const m = /^([0-9a-f]{16})\.(\d+)\.(\d+)$/.exec(owner);
  if (!m || m[1] !== machineTag()) return false;
  return processStart(Number(m[2])) !== m[3];
}

export const ROLE_TAG = { vf_role: 'job-container' } as const;
/** Only root can touch it (/root is 0700 in the image): the job's user cannot keep a Sandbox alive or end it. */
export const LEASE_FILE = '/root/.vf-lease';
/** The Sandbox's main process: ends the Sandbox once the lease is older than `seconds`. */
export function leaseCommand(seconds: number): string[] {
  return ['sh', '-c', `f=${LEASE_FILE}; touch "$f" || exit 3; while sleep 5; do now=$(date +%s); seen=$(stat -c %Y "$f" 2>/dev/null || echo 0); if [ $((now - seen)) -gt ${seconds} ]; then echo "viralfarm: the lease expired" >&2; exit 3; fi; done`];
}

/**
 * Run as root once at start. Docker's read-only root file system has no counterpart on Modal (the root file system is
 * writable), and the image leaves some places to the job's user: measured 2026-12-05 in the worker image, the base
 * image's /ms-playwright (the browser itself) and /home/pwuser are owned by uid 1001, and /var/tmp and /run/lock are
 * world-writable. So: the work folder is made (empty, the job user's, 0700); everything else the job's user owns is
 * given to root (whole trees, found by one `find` of the root file system: about 2 s); every world-writable folder but
 * /tmp and /dev/shm loses its write bit for others. What stays writable to the job: the work folder, /tmp, /dev/shm.
 */
export function setupScript(uid: string, gid: string, workDir: string): string {
  const prune = `\\( -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /__modal -o -path ${workDir} \\) -prune`;
  return [
    `install -d -o ${uid} -g ${gid} -m 0700 ${workDir}`,
    `{ find / -xdev ${prune} -o -user ${uid} -print -prune 2>/dev/null | while IFS= read -r p; do chown -hR 0:0 "$p"; done; }`,
    `{ find / -xdev ${prune} -o -type d -perm -0002 -print 2>/dev/null | while IFS= read -r d; do chmod o-w "$d"; done; }`,
  ].join(' && ');
}

/**
 * Reasons that are the job's own (provable against it): it went over its memory limit, or reached its lifetime. Every
 * other reason a Sandbox ends on its own is not provable against the job: preempted (a GPU Sandbox), a platform fault,
 * memory contention or thrashing on Modal's side, a scheduling timeout, our app stopped, a spend limit, a termination
 * nobody here asked for, the main process (the lease) ended because the control plane lost it, or no reason given.
 */
const JOB_REASONS = /^(termination_reason_)?(memory_limit|timeout|idle_timeout)$/i;   // Modal reports them lower-case (`failed`, measured)

/** Whether a Sandbox that ended on its own did so for a cause not provable against the job. Unknown: yes. */
export function hostCausedReason(reason: string | null): boolean {
  return !(reason && JOB_REASONS.test(reason));
}

// ---------------------------------------------------------------------------------------------------------------------
// The container
// ---------------------------------------------------------------------------------------------------------------------

/** What a container was asked for and how long it lived (REQ-TECH-80): set beside Modal's figure for it. */
export interface ContainerUsage {
  host: 'modal';
  sandboxId: string;
  appId: string;
  imageId: string;
  name: string;
  jobId: string;
  stage: string | null;
  gpu: string | null;
  cpu: number;
  memoryMiB: number;
  lifetimeSeconds: number;
  /** When creation was asked (ISO); when Modal answered; when its end was seen. */
  requestedAt: string;
  startedAt: string;
  endedAt: string | null;
  /** destroyed (by us), or Modal's reason when it ended on its own. */
  ended: string | null;
  hostCaused: boolean;
  tags: Record<string, string>;
}

/** `p`, or a rejection after `ms`. */
function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => { t = setTimeout(() => reject(new Error(`no answer from Modal within ${ms} ms`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

interface Raw { code: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; truncated: boolean; durationMs: number; error: unknown }

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_PREFIX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/;
const IMAGE_REF = /^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]{0,254}$/;
const GPU_DEVICES = /^(all|\d{1,2})$/;

export class ModalJobContainer implements JobContainer {
  readonly workDir: string;
  readonly notes: string[] = [];
  hostCaused = false;
  private manifest = new Map<string, string>();
  private destroyed = false;
  private endSeen: SandboxState | null = null;
  private removal: Promise<void> | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  readonly usage: ContainerUsage;

  constructor(readonly jobId: string, readonly name: string, readonly limits: ContainerLimits, private cfg: HostConfig, private settings: ModalSettings, private sb: SandboxRef, usage: ContainerUsage, private onEnd: (u: ContainerUsage) => void) {
    this.workDir = cfg.workDir;
    this.usage = usage;
  }

  get sandboxId(): string { return this.sb.id; }
  /** Modal's Sandbox id, for the container's record (REQ-TECH-80). */
  get hostId(): string { return this.sb.id; }

  // ---- the lease ---------------------------------------------------------------------------------------------------

  startLease(): void {
    const every = Math.max(1000, Math.floor((this.settings.leaseSeconds * 1000) / 4));
    this.leaseTimer = setInterval(() => { void this.touchLease(); }, every);
    this.leaseTimer.unref?.();
  }
  private async touchLease(): Promise<void> {
    if (this.destroyed || this.endSeen) { this.stopLease(); return; }
    try { const p = await this.sb.exec(['touch', LEASE_FILE], {}); p.cancel(); await p.wait(); } catch { /* the next look, or the gone check, sees it */ }
  }
  private stopLease() { if (this.leaseTimer) { clearInterval(this.leaseTimer); this.leaseTimer = null; } }

  // ---- commands ----------------------------------------------------------------------------------------------------

  /** Variable names the caller passed at start: kept even if they look like Modal's own. */
  startEnvNames: string[] = [];

  /**
   * A command as the job's user, with the in-box limits Modal does not offer itself, and without the variables Modal
   * and its image builder add to every process (MODAL_*, PIP_*, PYTHON*, UV_*, SOURCE_DATE_EPOCH, SSL_CERT_DIR:
   * measured 2026-12-05; none a credential, but PYTHONPATH and PYTHONHASHSEED would change what the job's own Python
   * does on Modal against Docker). A name the caller passed itself (at start or for this command) is kept.
   */
  wrap(argv: string[], runEnvNames: string[] = []): string[] {
    const [uid, gid] = this.cfg.user.split(':');
    const fileBytes = Math.max(this.limits.workDiskMb, this.limits.tmpDiskMb) * 1024 * 1024;
    const keep = [...new Set([...this.startEnvNames, ...runEnvNames])];
    const keepTest = keep.length ? ` | grep -vxE '${keep.join('|')}'` : '';
    return [
      'prlimit', `--nproc=${this.limits.pids}:${this.limits.pids}`, `--fsize=${fileBytes}:${fileBytes}`, '--core=0:0', '--',
      'setpriv', `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--inh-caps=-all', '--bounding-set=-all', '--no-new-privs', '--',
      'sh', '-c', `for v in $(env | cut -d= -f1 | grep -E '^(MODAL_|PIP_|PYTHON|UV_|SOURCE_DATE_EPOCH$|SSL_CERT_DIR$)'${keepTest}); do unset "$v"; done; exec "$@"`, 'vf-job',
      ...argv,
    ];
  }

  /** Runs `argv` in the Sandbox and collects its output, with this process's own clock (Modal's leaves children). */
  private async exec(argv: string[], o: { stdin?: Buffer; env?: Record<string, string>; workdir?: string; timeoutMs?: number; maxBytes?: number; onTimeout?: () => Promise<void>; onChunk?: (b: Buffer) => void }): Promise<Raw> {
    const t0 = Date.now();
    const maxBytes = o.maxBytes ?? 16 * 1024 * 1024;
    const out: Buffer[] = [], err: Buffer[] = [];
    let outLen = 0, errLen = 0, truncated = false, timedOut = false, error: unknown = null;
    let p: ExecRef;
    try { p = await this.sb.exec(argv, { stdin: o.stdin, env: o.env, workdir: o.workdir }); } catch (e) {
      return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, truncated: false, durationMs: Date.now() - t0, error: e };
    }
    // the reader's refusal (onChunk throws) ends the wait at once: the caller kills what still runs
    let abort: () => void = () => {};
    const aborted = new Promise<'aborted'>((resolve) => { abort = () => resolve('aborted'); });
    const take = (which: 'out' | 'err') => (c: Uint8Array) => {
      const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
      if (which === 'out' && o.onChunk) {
        if (error) return;
        try { o.onChunk(b); } catch (e) { error = e; p.cancel(); abort(); }
        return;
      }
      if (which === 'out') {
        if (outLen + b.length > maxBytes) { truncated = true; const keep = maxBytes - outLen; if (keep > 0) { out.push(Buffer.from(b.subarray(0, keep))); outLen += keep; } return; }
        out.push(Buffer.from(b)); outLen += b.length;
      } else {
        if (errLen + b.length > maxBytes) { truncated = true; const keep = maxBytes - errLen; if (keep > 0) { err.push(Buffer.from(b.subarray(0, keep))); errLen += keep; } return; }
        err.push(Buffer.from(b)); errLen += b.length;
      }
    };
    const pump = async (it: AsyncIterable<Uint8Array>, f: (c: Uint8Array) => void) => { for await (const c of it) f(c); };
    const finished = (async () => {
      await Promise.all([pump(p.stdout, take('out')).catch((e) => { if (!error) error = e; }), pump(p.stderr, take('err')).catch(() => undefined), p.stdinDone.catch(() => undefined)]);
      return p.wait();
    })();
    finished.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => { if (o.timeoutMs) timer = setTimeout(() => resolve('timeout'), o.timeoutMs); });
    const settled = finished.then(() => 'done' as const, () => 'done' as const);
    try {
      const first = await Promise.race([settled, timeout, aborted]);
      let code: number | null = null;
      if (first === 'aborted') p.cancel();
      else if (first === 'timeout') {
        timedOut = true;
        try { if (o.onTimeout) await o.onTimeout(); } catch { /* the backstop below still applies */ }
        // the job's processes are killed (or the Sandbox is gone), so the streams end. If they do not within 30 s, stop
        // waiting (onTimeout's caller has destroyed the Sandbox if the kill could not run).
        const backstop = new Promise<'backstop'>((resolve) => { const t = setTimeout(() => resolve('backstop'), 30_000); t.unref?.(); });
        if ((await Promise.race([settled, backstop])) === 'backstop') p.cancel();
      } else code = await finished.catch((e) => { if (!error) error = e; return null; });
      return { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated, durationMs: Date.now() - t0, error };
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Kills every process the job's user has in the Sandbox (not root's lease). False if it could not. */
  private async killAll(): Promise<boolean> {
    const [uid, gid] = this.cfg.user.split(':');
    // not under prlimit: the kill must start even when the job holds every process slot its user may have
    const argv = ['setpriv', `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--no-new-privs', '--', 'sh', '-c', 'kill -9 -1 2>/dev/null; kill -9 -1 2>/dev/null; exit 0'];
    for (let i = 0; i < 2; i++) {
      // 10 s: a Sandbox at its memory limit stops answering (measured: no kill, no exec, for minutes); then it is terminated
      const r = await this.exec(argv, { timeoutMs: 10_000 });
      if (!r.error && r.code === 0) return true;
      if (!(await this.running())) return false;
    }
    return false;
  }

  /** The Sandbox's state; records its end (and whether the host caused it) the first time it is seen ended. */
  private async running(): Promise<boolean> {
    if (this.destroyed) return false;
    if (this.endSeen) return false;
    let st: SandboxState;
    try { st = await this.sb.state(); } catch (e) {
      // the state cannot be read: try once more, then treat the Sandbox as alive (the operation's own error stands)
      try { st = await this.sb.state(); } catch { return true; }
    }
    if (st.running) return true;
    this.sawEnd(st);
    return false;
  }

  private sawEnd(st: SandboxState) {
    if (this.endSeen || this.destroyed) return;
    this.endSeen = st;
    this.stopLease();
    const host = hostCausedReason(st.reason);
    if (host) {
      this.hostCaused = true;
      this.notes.push(`Modal ended the Sandbox ${this.sb.id} on its own (${st.reason ?? 'reason not given'}${st.message ? `: ${st.message}` : ''}), a cause not provable against the job`);
    } else {
      this.notes.push(`the Sandbox ${this.sb.id} ended: ${st.reason}`);
    }
    this.finishUsage(st.reason ?? 'unknown', host);
  }

  private finishUsage(ended: string, hostCaused: boolean) {
    if (this.usage.endedAt) return;
    this.usage.endedAt = new Date().toISOString();
    this.usage.ended = ended;
    this.usage.hostCaused = hostCaused;
    try { this.onEnd(this.usage); } catch { /* a listener's fault is not the container's */ }
  }

  private async gone(what: string, detail = ''): Promise<HostError> {
    const why = this.destroyed ? 'it was destroyed' : `it is no longer running (${this.endSeen?.reason ?? 'its lifetime, a crash, or destroy'})`;
    return new HostError('gone', `${what}: the job's container ${this.name} (Modal Sandbox ${this.sb.id}) is gone; ${why}.${detail ? ` Modal said: ${detail.trim().slice(0, 300)}` : ''}`);
  }

  async copyIn(files: FileSet): Promise<void> {
    if (!(files instanceof Map)) throw new HostError('bad-input', 'copyIn takes a Map of name to Buffer');
    for (const [name, data] of files) {
      if (!Buffer.isBuffer(data)) throw new HostError('bad-input', `${name}: content must be a Buffer`);
      assertNoSecrets([[`the file ${name} copied in`, data.toString('latin1')], [`a file name copied in`, name]]);
    }
    if (this.destroyed) throw await this.gone('copyIn');
    const archive = packTar(files);
    const r = await this.exec(this.wrap(['tar', '-x', '-f', '-', '-C', this.workDir, '--no-same-owner', '--no-same-permissions', '-m']), { stdin: archive, timeoutMs: 10 * 60_000 });
    if (r.error || r.code !== 0) {
      if (!(await this.running())) throw await this.gone('copyIn', r.error ? String((r.error as Error).message ?? r.error) : r.stderr.toString());
      throw new HostError('copy-in-failed', `copying ${files.size} files into ${this.workDir} failed: ${(r.error ? String((r.error as Error).message ?? r.error) : r.stderr.toString()).trim().slice(0, 500)}`);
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
    if (this.destroyed || this.endSeen) throw await this.gone('run');
    const r = await this.exec(this.wrap(argv, env.map(([k]) => k)), {
      stdin: opts.stdin === undefined ? undefined : Buffer.from(opts.stdin),
      env: env.length ? Object.fromEntries(env) : undefined,
      workdir: cwd,
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxOutputBytes,
      // the time limit: every process the job has is killed, including any that left the command's group; if even that
      // cannot run, the Sandbox is terminated: the control plane does not leave code it cannot stop
      onTimeout: async () => { if (!(await this.killAll())) await this.destroy(); },
    });
    if (r.timedOut) return { exitCode: null, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: true, outputTruncated: r.truncated, durationMs: r.durationMs };
    if (r.error || r.code === null) {
      if (!(await this.running())) throw await this.gone('run', r.error ? String((r.error as Error).message ?? r.error) : '');
      throw new HostError('host-unavailable', `running a command in the Modal Sandbox ${this.sb.id} failed: ${String((r.error as Error)?.message ?? r.error).slice(0, 300)}`);
    }
    // a non-zero exit may be the command's own, or the Sandbox's end: ask which
    if (r.code !== 0 && !(await this.running())) throw await this.gone('run', r.stderr.toString());
    return { exitCode: r.code, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: false, outputTruncated: r.truncated, durationMs: r.durationMs };
  }

  /** As ./docker.ts streamOut: the work folder as tar, through the strict reader, never held whole. */
  private async streamOut(opts: CopyOutOptions, makeSink: (name: string, size: number) => EntrySink): Promise<{ names: ReadonlySet<string>; skipped: string[] }> {
    if (this.destroyed || this.endSeen) throw await this.gone('copyOut');
    if (opts.stopProcesses !== false && !(await this.killAll())) {
      if (!(await this.running())) throw await this.gone('copyOut');
      throw new HostError('copy-out-failed', 'could not stop the job\'s processes before copying out');
    }
    const parser = new StrictTarStream(copyOutLimits(this.cfg, this.limits), makeSink);
    let refused: unknown = null;
    const r = await this.exec(this.wrap(['tar', '-c', '-f', '-', '--format=posix', '--numeric-owner', '--no-xattrs', '--no-acls', '--no-selinux', '.']), {
      workdir: this.workDir, timeoutMs: 10 * 60_000, maxBytes: 65536,
      onChunk: (chunk) => { try { parser.push(chunk); } catch (e) { refused = e; throw e; } },
      onTimeout: async () => { if (!(await this.killAll())) await this.destroy(); },
    });
    if (refused) {
      // the reader refused (or a file could not be written here): the stream was cut at once; the tar still running in
      // the Sandbox is stopped, and the Sandbox terminated if even that cannot run
      if (!(await this.killAll())) await this.destroy();
      throw refused;
    }
    if (r.timedOut) throw new HostError('copy-out-failed', 'reading the work folder took more than 10 minutes');
    if (r.error || r.code !== 0) {
      if (!(await this.running())) throw await this.gone('copyOut', r.error ? String((r.error as Error).message ?? r.error) : r.stderr.toString());
      throw new HostError('copy-out-failed', `reading the work folder failed: ${(r.error ? String((r.error as Error).message ?? r.error) : r.stderr.toString()).trim().slice(0, 500)}`);
    }
    parser.finish();
    const skipped = [...r.stderr.toString().matchAll(/^tar: \.\/(.+): socket ignored$/gm)].map((m) => m[1]).sort();
    return { names: parser.fileNames, skipped };
  }

  async copyOut(opts: CopyOutOptions = {}): Promise<CopyOutResult> {
    const changed: FileSet = new Map();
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
    // folders this call makes on the way to a file: removed again (deepest first, if empty) when it fails, so a refused
    // copy leaves nothing behind whatever order the archive lists its entries in (Modal's file system lists a folder
    // before the files beside it where Docker's tmpfs did not: found by tests/req-tech-41 on Modal)
    const madeDirs: string[] = [];
    let openFd: number | null = null;
    try {
      const { names, skipped } = await this.streamOut(opts, (name) => {
        let cur = root;
        for (const part of name.split('/').slice(0, -1)) { cur = path.join(cur, part); if (!fs.existsSync(cur)) madeDirs.push(cur); }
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
      for (const d of madeDirs.reverse()) { try { fs.rmdirSync(d); } catch { /* not empty (not ours), or gone */ } }
      throw e;
    }
  }

  /**
   * Terminates the Sandbox (Modal: SIGKILL of everything in it). Calls made while a removal is under way wait for that
   * same removal. Returns once Modal no longer reports it running, or after about 60 s of trying (best effort; the
   * Sandbox's lifetime and lease remain). Never throws.
   */
  destroy(): Promise<void> {
    const wasEnded = this.endSeen;
    this.destroyed = true;
    this.stopLease();
    this.removal ??= (async () => {
      const deadline = Date.now() + 60_000;
      for (let i = 0; ; i++) {
        // each call bounded: a Sandbox that stopped answering must not hold destroy (the lifetime remains the backstop)
        try { await bounded(this.sb.terminate(), 15_000); } catch { /* best effort; checked below */ }
        let st: SandboxState | null = null;
        try { st = await bounded(this.sb.state(), 15_000); } catch { st = null; }
        if ((st && !st.running) || Date.now() > deadline) break;
        await new Promise((res) => setTimeout(res, Math.min(2000, 200 * 2 ** i)));
      }
      if (!wasEnded) this.finishUsage('destroyed', false);
    })();
    return this.removal;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------------------------------------------------

export interface ModalHostOptions {
  /** Modal's API; default the npm package `modal` (loaded at the first start). Tests give a stand-in. */
  api?: ModalApi | (() => Promise<ModalApi>);
  /** Settings; default the process's environment (./modal.ts modalSettings). Read at each start. */
  env?: Record<string, string | undefined>;
  /** Called once per container when its end is seen (destroyed or ended on its own), with what it was asked for. */
  onUsage?: (u: ContainerUsage) => void;
}

/** The sweep of Sandboxes whose owner is gone, once per process and app. */
const swept = new Map<string, Promise<string[]>>();

export class ModalHost implements WorkerHost {
  readonly kind = 'modal';
  /** Each container gets a card of its own (one Sandbox, one card): no two renders share one. */
  readonly cardPerContainer = true;
  private apiP: Promise<ModalApi> | null = null;

  constructor(private readonly o: ModalHostOptions = {}) {}

  /** Modal's API, made (and the npm package loaded) on first use. */
  api(): Promise<ModalApi> {
    const env = this.o.env ?? process.env;
    this.apiP ??= (async () => {
      const a = this.o.api;
      if (typeof a === 'function') return a();
      if (a) return a;
      return realModalApi(modalSettings(env).environment ?? undefined);
    })().catch((e) => { this.apiP = null; throw new HostError('host-unavailable', `cannot reach Modal: ${String((e as Error)?.message ?? e).slice(0, 300)}`); });
    return this.apiP;
  }

  /** Releases the connection to Modal (the Sandboxes keep running until destroyed). */
  async close(): Promise<void> {
    if (!this.apiP) return;
    try { (await this.apiP).close?.(); } catch { /* never opened */ }
    this.apiP = null;
  }

  /**
   * Terminates the Sandboxes of this app whose owner was a process on this machine that has ended (a control plane that
   * was killed). Another machine's, and a live owner's, are left: their own lease ends them. Returns the ids terminated.
   */
  async sweep(): Promise<string[]> {
    const s = modalSettings(this.o.env ?? process.env);
    const api = await this.api();
    const appId = await api.appId(s.app);
    const gone: string[] = [];
    for await (const sb of api.list(appId, { ...ROLE_TAG })) {
      let tags: Record<string, string>;
      try { tags = await sb.tags(); } catch { continue; }
      if (tags.vf_owner && modalOwnerGone(tags.vf_owner)) {
        try { await sb.terminate(); gone.push(sb.id); } catch { /* its lease ends it */ }
      }
    }
    return gone;
  }

  async start(opts: StartOptions): Promise<JobContainer> {
    const env0 = this.o.env ?? process.env;
    if (opts?.stage !== undefined && (typeof opts.stage !== 'string' || !STAGE_NAME.test(opts.stage))) throw new HostError('bad-input', `a stage name is lower-case letters and _, not ${JSON.stringify(opts.stage)}`);
    let cfg: HostConfig, s: ModalSettings;
    try { cfg = hostConfig(env0, opts?.stage); s = modalSettings(env0); } catch (e) { throw new HostError('bad-input', (e as Error).message); }
    if (!opts || typeof opts.jobId !== 'string' || !JOB_ID.test(opts.jobId)) throw new HostError('bad-input', 'jobId must be 1 to 64 letters, digits, - or _');
    if (opts.allowList && opts.allowList.length > 0) {
      // Modal could enforce one (an OutboundPolicy, outside the box); no requirement asks for it yet, so every job
      // container has no network at all, as on Docker, and a non-empty list is refused rather than half-honoured
      throw new HostError('allow-list-unsupported', `the Modal host runs every job container with no network at all (blockNetwork) and takes no allow-list yet (${opts.allowList.length} entr${opts.allowList.length === 1 ? 'y' : 'ies'} given)`);
    }
    const limits: ContainerLimits = { ...cfg.limits, ...(opts.limits ?? {}) };
    try { assertValidLimits(limits); } catch (e) { throw new HostError('bad-input', (e as Error).message); }
    if (limits.cpus < 0.125) throw new HostError('bad-input', 'limits: Modal\'s smallest processor share is 0.125 cores');
    if (limits.memoryMb < 128) throw new HostError('bad-input', 'limits: Modal\'s smallest memory is 128 MiB');
    if (limits.maxSeconds > 24 * 3600 || limits.maxSeconds < 10) throw new HostError('bad-input', 'limits: a Modal Sandbox lives 10 s to 24 hours (Modal refuses others: measured)');
    const env = assertSafeEnv(opts.env, 'start env');
    if (env.some(([k]) => k === 'HOME')) throw new HostError('bad-input', 'HOME is set by the host');
    const ref = opts.image ?? cfg.image;
    if (!IMAGE_REF.test(ref)) throw new HostError('bad-input', `not an image reference: ${JSON.stringify(ref)}`);
    const prefix = opts.namePrefix ?? 'vf-job-';
    if (!NAME_PREFIX.test(prefix)) throw new HostError('bad-input', `bad name prefix ${JSON.stringify(prefix)}`);
    if (opts.gpu !== undefined && (opts.gpu === null || typeof opts.gpu !== 'object')) throw new HostError('bad-input', 'gpu is { devices?: "all" | "<index>" } or absent');
    if (opts.gpu?.devices !== undefined && !GPU_DEVICES.test(opts.gpu.devices)) throw new HostError('bad-input', `gpu.devices is "all" or one card's index, not ${JSON.stringify(opts.gpu.devices)}`);
    // the image: a Modal id given as such, else the pinned id of the kind asked for
    const imageId = MODAL_IMAGE_ID.test(ref) ? ref : opts.gpu ? s.gpuImageId : s.imageId;
    if (!imageId) throw new HostError('start-failed', `no Modal image is pinned for a container ${opts.gpu ? 'with' : 'without'} the graphics card: set ${opts.gpu ? 'MODAL_GPU_IMAGE_ID' : 'MODAL_IMAGE_ID'} (tools/modal/build-image.sh prints it)`);
    const name = `${prefix}${opts.jobId}-${crypto.randomBytes(4).toString('hex')}`;
    const tags: Record<string, string> = { ...ROLE_TAG, vf_owner: modalOwner(), vf_job: opts.jobId, vf_stage: opts.stage ?? 'none', vf_name: name, vf_prefix: prefix };
    const spec: Omit<SandboxSpec, 'appId'> = {
      imageId, cpu: limits.cpus, memoryMiB: limits.memoryMb, ...(opts.gpu ? { gpu: s.gpu } : {}),
      timeoutMs: limits.maxSeconds * 1000, env: { HOME: '/tmp', ...Object.fromEntries(env) }, command: leaseCommand(s.leaseSeconds), tags, blockNetwork: true,
    };
    // nothing handed to Modal may carry a credential (REQ-TECH-42), as for Docker's run arguments
    assertNoSecrets([['the Sandbox\'s settings', JSON.stringify(spec)]]);

    const api = await this.api();
    let appId: string;
    try { appId = await api.appId(s.app); } catch (e) { throw new HostError('host-unavailable', `cannot reach Modal's app ${s.app}: ${String((e as Error)?.message ?? e).slice(0, 300)}`); }
    if (!swept.has(appId)) swept.set(appId, this.sweep().catch(() => []));
    await swept.get(appId);
    try { await api.checkImage(imageId); } catch (e) {
      if (transient(e)) throw new HostError('host-unavailable', `cannot reach Modal to look up the image ${imageId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      throw new HostError('start-failed', `the Modal image ${imageId} is not available: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    }
    const requestedAt = new Date().toISOString();
    let sb: SandboxRef | null = null;
    for (let attempt = 0; ; attempt++) {
      try { sb = await api.create({ ...spec, appId }); break; } catch (e) {
        // a transient fault is tried again; a Sandbox a lost answer may have made anyway is ended by its lease
        if (transient(e) && attempt < s.createRetries) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
        const said = String((e as Error)?.message ?? e).slice(0, 400);
        if (opts.gpu && /ResourceExhausted|resource.?exhausted|schedul|capacity|gpu/i.test(`${(e as Error)?.name ?? ''} ${said}`)) throw new HostError('gpu-unavailable', `Modal could not give a ${s.gpu} graphics card now; a container with the card is never started without it. Modal said: ${said}`);
        if (transient(e)) throw new HostError('host-unavailable', `Modal did not answer the Sandbox's creation (${attempt + 1} tries): ${said}`);
        throw new HostError('start-failed', `Modal refused the Sandbox: ${said}`);
      }
    }
    const usage: ContainerUsage = {
      host: 'modal', sandboxId: sb.id, appId, imageId, name, jobId: opts.jobId, stage: opts.stage ?? null, gpu: opts.gpu ? s.gpu : null,
      cpu: limits.cpus, memoryMiB: limits.memoryMb, lifetimeSeconds: limits.maxSeconds, requestedAt, startedAt: new Date().toISOString(),
      endedAt: null, ended: null, hostCaused: false, tags,
    };
    const onEnd = (u: ContainerUsage) => {
      if (s.usageLog) { try { fs.appendFileSync(s.usageLog, `${JSON.stringify(u)}\n`); } catch { /* the log is a record, not a gate */ } }
      this.o.onUsage?.(u);
    };
    const c = new ModalJobContainer(opts.jobId, name, limits, cfg, s, sb, usage, onEnd);
    c.startEnvNames = env.map(([k]) => k);
    c.startLease();
    // the work folder: empty, the job user's own, mode 0700; and nothing else writable by the job's user but /tmp and
    // /dev/shm (root does it, ./setupScript; nothing of the caller's runs as root)
    const [uid, gid] = cfg.user.split(':');
    const setup = await (async () => {
      try {
        const p = await sb.exec(['sh', '-c', setupScript(uid, gid, cfg.workDir)], {});
        const errs: Buffer[] = [];
        const drain = async (it: AsyncIterable<Uint8Array>, keep: boolean) => { for await (const ch of it) if (keep) errs.push(Buffer.from(ch)); };
        await Promise.all([drain(p.stdout, false), drain(p.stderr, true), p.stdinDone.catch(() => undefined)]);
        const code = await p.wait();
        return code === 0 ? null : `exit ${code}: ${Buffer.concat(errs).toString().slice(0, 300)}`;
      } catch (e) { return String((e as Error)?.message ?? e).slice(0, 300); }
    })();
    if (setup !== null) {
      await c.destroy();
      throw new HostError('start-failed', `the Modal Sandbox started but its work folder could not be made: ${setup}`);
    }
    return c;
  }
}
