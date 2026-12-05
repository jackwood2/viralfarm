// The worker host seam (REQ-TECH-13, 41, 42, 43). Which service hosts job containers is open (A4); the
// local Docker host is the only implementation.
//
// What any implementation of WorkerHost must guarantee, to be equivalent to the local one (and so what a
// candidate under A4 is to be judged against):
//   1. One container (or micro-VM) per job, from the worker image, with an empty work folder; the host's
//      isolation keeps one job from reading another's files or processes.
//   2. Nothing written inside survives `destroy` or the end of the total time: no shared or persistent disk.
//   3. Commands run as a user without administrator rights, with no way to gain them.
//   4. Processor, memory, process count, disk (work folder and scratch) and total time are limited, and
//      going over a limit stops that job only.
//   5. No network by default. An allow-list with entries must be enforced by the host itself, at the
//      network level, or `start` must refuse it (as the local host does).
//   6. Nothing from the control plane's environment reaches the container: only the variables passed in
//      `env`, after the credential guard (./secrets.ts). The image's own settings (environment, labels,
//      entrypoint, command, user) and its build history are checked with the same guard before a container
//      starts, and an image carrying a credential is refused (./docker.ts, checkImage).
//      NOT checked at start: the files inside the image's layers. The build must not put a credential in
//      the image; the place to prove it is the image's own test (tests/req-tech-44.spec.ts, another
//      Implementer's), which should export the built image's files (`docker create` + `docker export`) and
//      assert that no file is a `.env`, a private key or a credentials file, and that no text file matches
//      the guard's credential shapes (./secrets.ts, findSecret), with any library documentation that
//      matches named in an allow-list so a new hit fails.
//   7. Copy-in and copy-out go through the control plane; copy-out returns regular files inside the work
//      folder only and never follows a link (use ./tar.ts's reader, or an equivalent check, on whatever the
//      service hands back; save with ./files.ts). Sockets are left out and named; every other special file
//      fails the copy-out.
//   8. A command's time limit kills every process the job started, not just the command; copy-out, unless
//      told not to, kills them first too.
//   9. Copy-out is bounded by what the control plane will receive, not by what the container claims: a per-
//      file, a total (by default the work folder's own size) and a file-count limit, checked against each
//      entry's declared (apparent) size before its bytes are read, the stream cut the moment one is passed,
//      and never the whole archive or (with copyOutTo) a whole file held in memory.
//  10. Limits can differ by stage (a render needs more processors, memory and time than an agent's tools).
//  11. A container does not outlive the process that started it (fix round 6): the local host's lease ends it when
//      that process ends, however it ends, and a sweep at the next start removes any whose owner is gone.
//  12. With the graphics card, the card's memory is bounded so the driver never spills a job's textures into host
//      memory that the container's memory limit does not count (./gpuwatch.ts).
export * from './types';
export { hostConfig, assertValidLimits, copyOutLimits, STAGE_NAME, type HostConfig } from './config';
export { DockerHost, startArgs, checkImage, gpuArgs, checkGpuRuntime, sweepOrphans, ownerId, ownerGone, OWNER_LABEL, gpuCard } from './docker';
export { lockCards, cardLockDir, CardLockError } from './cardlock';
export { modalRates, modalPricePerSecond, costUsdMicros, picosPerSecond, PriceConfigError, type ModalRates, type Resources, type PricePerSecond } from './price';
export {
  postgresContainerLedger, CONTAINER_ALERTS,
  type ContainerLedger, type ContainerStart, type ContainerEnd, type NotStarted, type ContainerKind, type Queryable,
} from './records';
export {
  ModalHost, ModalJobContainer, modalSettings, realModalApi, transient, machineTag, modalOwner, modalOwnerGone, leaseCommand, hostCausedReason, setupScript,
  LEASE_FILE, ROLE_TAG, MODAL_IMAGE_ID,
  type ModalApi, type ModalHostOptions, type ModalSettings, type SandboxRef, type SandboxSpec, type SandboxState, type ExecRef, type ContainerUsage,
} from './modal';
export { hostFromEnv, hostKind, type HostKind } from './select';
export {
  GpuWatch, gpuWatchConfig, cardsFreeMb, cardProcesses, parseCardProcesses, parseCardProcessesByCard, cardProcessesByCard, containerMemoryMb, WatchVerdict, WATCH_RULES,
  type GpuWatchConfig, type GpuWatchOptions, type CardProcess, type CardProcessOn, type Watched,
} from './gpuwatch';
export { findSecret, assertNoSecrets, assertSafeEnv, controlPlaneSecrets, SECRET_NAME } from './secrets';
export { packTar, unpackTarStrict, safeRelativeName, StrictTarStream, type CopyOutLimits, type EntrySink } from './tar';
export { readFolder, saveFiles, openSafeFile } from './files';
