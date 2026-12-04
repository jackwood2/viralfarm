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
//      `env`, after the credential guard (./secrets.ts). No credential in the image, in the host's
//      settings for the container, or in files the host itself adds.
//   7. Copy-in and copy-out go through the control plane; copy-out returns regular files inside the work
//      folder only and never follows a link (use ./tar.ts's reader, or an equivalent check, on whatever the
//      service hands back; save with ./files.ts).
//   8. A command's time limit kills every process the job started, not just the command.
export * from './types';
export { hostConfig, assertValidLimits, type HostConfig } from './config';
export { DockerHost, startArgs } from './docker';
export { findSecret, assertNoSecrets, assertSafeEnv, controlPlaneSecrets, SECRET_NAME } from './secrets';
export { packTar, unpackTarStrict, safeRelativeName } from './tar';
export { readFolder, saveFiles } from './files';
