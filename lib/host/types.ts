// The worker host seam (REQ-TECH-13, 41, 42, 43; open assumption A4).
//
// What the control plane needs from any service that runs one sandboxed container per job. The local
// implementation (./docker.ts) drives the `docker` command line and is what tests and development use; a
// hosted service chosen under A4 is one more implementation of `WorkerHost`. What such an implementation
// must guarantee is written next to each member below; ./index.ts sums it up.

/** Limits a job's container runs under (REQ-TECH-43). Values come from ./config.ts; none is decided. */
export interface ContainerLimits {
  /** Processor cores (may be fractional). */
  cpus: number;
  /** Memory in MiB, everything the container holds in memory included (its temporary file systems too). No swap. */
  memoryMb: number;
  /** Most processes and threads alive at once. */
  pids: number;
  /** Size of the work folder in MiB. Also the most one copy-out brings back, by default. */
  workDiskMb: number;
  /** Most files and folders the work folder can hold (and one copy-out may bring back). */
  workFiles: number;
  /** Size of the scratch space (`/tmp`) in MiB: the browser's profile, caches. */
  tmpDiskMb: number;
  /** Size of shared memory (`/dev/shm`) in MiB: Chromium uses it between its processes. */
  shmMb: number;
  /** Total run time in seconds, counted from start. At the end the container and everything in it is destroyed. */
  maxSeconds: number;
}

export interface StartOptions {
  /** The job's id: letters, digits, `-` and `_`, at most 64. Not a secret; it is visible in the host's listings. */
  jobId: string;
  /** Overrides of the configured limits. */
  limits?: Partial<ContainerLimits>;
  /**
   * Network addresses the container may reach. Empty (the default) means none at all. A non-empty list needs
   * a host that enforces it; the local Docker host refuses one rather than pretend (REQ-TECH-43).
   */
  allowList?: string[];
  /** Environment variables for every command run in the container. Refused if any looks like a credential (REQ-TECH-42). */
  env?: Record<string, string>;
  /** The worker image; defaults to the configured one. */
  image?: string;
  /** Prefix of the container's name, so a host's listing shows whose it is (tests use their own). */
  namePrefix?: string;
  /**
   * The stage this container is for (letters and `_`, e.g. `render`, `scene_code`). Limits are then read
   * from the stage's own variables first (`JOB_RENDER_CPUS`, ...), so a render container can be given more
   * processors, memory and time than an agent's tools. `limits` still overrides both.
   */
  stage?: string;
  /**
   * Give the container the machine's NVIDIA graphics card (RENDER_MODE=sandbox-gpu). Absent (the default): no card,
   * and the `docker run` arguments are exactly what they are without this option. Present: `--gpus` and a mask over
   * the driver daemon's socket are added (./docker.ts, gpuArgs) and nothing else about the container changes. A
   * machine without the NVIDIA container runtime or without the card fails `start` with `gpu-unavailable`; it never
   * starts a container without the card instead.
   */
  gpu?: GpuOptions;
}

export interface GpuOptions {
  /**
   * Which card: `all` (the default) or one card's index, e.g. `0`. On a machine with more than one card the local
   * Docker host refuses `all` (`bad-input`): the watchdog judges a container by the card it was given, and two renders
   * must never share one. Modal: ignored (one card per Sandbox).
   */
  devices?: string;
}

export interface RunOptions {
  /** Time limit for this command in ms. When it passes, every process the job has started is killed. */
  timeoutMs: number;
  /** Extra environment for this command (checked like StartOptions.env). */
  env?: Record<string, string>;
  /** Working folder inside the container (default: the work folder). */
  cwd?: string;
  /** Bytes for the command's standard input. */
  stdin?: Buffer | string;
  /** Most bytes kept of each of stdout and stderr (default 16 MiB); the rest is dropped and `outputTruncated` set. */
  maxOutputBytes?: number;
}

export interface RunResult {
  /** The command's exit code; null if it was killed for the time limit or the container went away. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
}

/** Files by path relative to the work folder, e.g. `film.js`, `parts/seg_000000.mp4`. */
export type FileSet = Map<string, Buffer>;

export interface CopyOutResult {
  /** Files that are new or whose content differs from what was copied in. */
  changed: FileSet;
  /** Files that were copied in and are gone. */
  deleted: string[];
  /** Sockets in the work folder: they hold no content, so they are left out, by name. */
  skipped?: string[];
}

/** One file `copyOutTo` wrote. */
export interface SavedFile {
  /** Absolute path on the control plane's side. */
  path: string;
  size: number;
  sha256: string;
}

export interface CopyOutToResult {
  /** New or changed files, written under the destination as they arrived. */
  changed: Map<string, SavedFile>;
  deleted: string[];
  skipped: string[];
}

export interface CopyOutOptions {
  /**
   * Kill every process the job still has running first (default true), so the copy is a still picture of the
   * work folder, not one being written while it is read. Copy-out ends a stage.
   */
  stopProcesses?: boolean;
}

/** One job's running container. Every method throws a HostError; `destroy` never does. */
export interface JobContainer {
  readonly jobId: string;
  /** The host's name for the container. */
  readonly name: string;
  /** The work folder inside the container (absolute, container side). */
  readonly workDir: string;
  /** The limits it was started with. */
  readonly limits: ContainerLimits;
  /**
   * Copies files into the work folder (REQ-TECH-41: the job's saved files, by the control plane, at the start
   * of a stage). Refused if any holds a credential (REQ-TECH-42).
   */
  copyIn(files: FileSet): Promise<void>;
  /** Runs a command (argv, no shell unless the caller asks for one) as the job's user. */
  run(argv: string[], opts: RunOptions): Promise<RunResult>;
  /**
   * The files the stage changed (REQ-TECH-41). Only regular files and folders inside the work folder come
   * out; a link of any kind, a special file, or a name that could resolve outside the work folder fails the
   * copy with code `copy-out-refused`, and nothing is returned.
   */
  copyOut(opts?: CopyOutOptions): Promise<CopyOutResult>;
  /**
   * The same, but each file is written under `dest` (a real folder on the control plane's side) as it
   * streams out, hashed on the way, so the control plane holds no whole file in memory. Unchanged files are
   * not left behind. On any failure the files this call wrote are removed. Prefer it for large outputs.
   */
  copyOutTo(dest: string, opts?: CopyOutOptions): Promise<CopyOutToResult>;
  /** Stops the container and destroys it with everything in it. Safe to call twice. */
  destroy(): Promise<void>;
  /** What the host did to the container on its own (the graphics card's watchdog, Modal ending it), for messages. */
  readonly notes?: readonly string[];
  /**
   * True when the host (the graphics card's watchdog, or Modal ending the Sandbox) ended or killed the container's work
   * for a cause not provable against the job: another process held the card, the card or its processes could not be
   * read, Modal preempted the Sandbox, and so on. A RECORD OF THE CAUSE ONLY: what ran is charged like any running time
   * (DECISIONS-PENDING 72, REQ-PROD-58); the caller raises an alert to the team, who may give credits back by hand
   * (REQ-PROD-64). Nothing is returned automatically.
   */
  readonly hostCaused?: boolean;
  /** The host's own id for the container (Docker's container id, Modal's Sandbox id), for its record (REQ-TECH-80). */
  readonly hostId?: string;
}

export interface WorkerHost {
  /** e.g. `docker-local`. */
  readonly kind: string;
  /**
   * True when every container started with `gpu` gets a graphics card of its own that nothing else of ours uses (one
   * Modal Sandbox, one card). False or absent: the machine's cards are shared by every container on it (local Docker),
   * so the caller allows one render per card (lib/render's slots and card locks).
   */
  readonly cardPerContainer?: boolean;
  /** Starts a job's container from the worker image, empty work folder, hardened, with limits. */
  start(opts: StartOptions): Promise<JobContainer>;
}

export type HostErrorCode =
  | 'host-unavailable'
  | 'bad-input'
  | 'secret-refused'
  | 'allow-list-unsupported'
  | 'start-failed'
  | 'gpu-unavailable'
  | 'gone'
  | 'copy-in-failed'
  | 'copy-out-refused'
  | 'copy-out-too-large'
  | 'copy-out-failed';

export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly detail?: unknown;
  constructor(code: HostErrorCode, message: string, detail?: unknown) {
    super(`[${code}] ${message}`);
    this.name = 'HostError';
    this.code = code;
    this.detail = detail;
  }
}
