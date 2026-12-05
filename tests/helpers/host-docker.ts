// Helpers for the worker host's tests (lib/host, REQ-TECH-41, 42, 43): whether Docker and the worker image
// are there, a host whose containers carry this file's name prefix, and clean-up of every container the
// tests made (also after a failure). Containers this file did not make are never touched.
//
// JOB_HOST_TESTS=modal (REQ-TECH-89): the same suites run against Modal Sandboxes (lib/host/modal.ts) instead: the
// host is a ModalHost, the "containers" are the running Sandboxes of the job app tagged with this file's prefix, and
// `inspect` says only whether one runs (Modal has no `docker inspect`: an assertion on Docker's own settings fails
// there, by design, and lib/host/README.md says which). Run it through tools/modal-probe/with-modal-env.sh with
// MODAL_IMAGE_ID set. Unset or anything else: Docker, exactly as before.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { DockerHost, ModalHost, type JobContainer, type RunResult, type StartOptions, type WorkerHost } from '../../lib/host';

/** The host the suites run against: `modal` with JOB_HOST_TESTS=modal, otherwise Docker. */
export const HOST_UNDER_TEST: 'docker' | 'modal' = process.env.JOB_HOST_TESTS === 'modal' ? 'modal' : 'docker';
const SANDBOXES_TOOL = path.resolve(__dirname, '..', '..', 'tools', 'modal', 'sandboxes.mjs');
/** Runs tools/modal/sandboxes.mjs (synchronously, as the Docker helpers run `docker`). */
function modalTool(args: string[]): any {
  const r = spawnSync(process.execPath, [SANDBOXES_TOOL, ...args], { encoding: 'utf8', timeout: 120_000, env: process.env });
  if (r.status !== 0) throw new Error(`tools/modal/sandboxes.mjs ${args.join(' ')} failed: ${(r.stderr || '').slice(0, 300)}`);
  return JSON.parse(r.stdout.trim() || 'null');
}

/** Every container the host tests start is named with this prefix. */
export const TEST_PREFIX = 'vf-test-host-';
/** The worker image as built locally (worker/README.md; tests/req-tech-44.spec.ts builds the same tag). */
export const TEST_IMAGE = process.env.WORKER_TEST_IMAGE || 'viralfarm-worker:test';

function sh(cmd: string, args: string[], timeout = 30_000) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout });
}

/** Null if Docker answers and the image exists; otherwise why the tests are skipped. */
export function hostSkipReason(): string | null {
  if (HOST_UNDER_TEST === 'modal') {
    if (!process.env.MODAL_TOKEN_ID || !process.env.MODAL_TOKEN_SECRET) return 'SKIPPED: JOB_HOST_TESTS=modal but Modal\'s token is not in the environment (run through tools/modal-probe/with-modal-env.sh)';
    if (!process.env.MODAL_IMAGE_ID) return 'SKIPPED: JOB_HOST_TESTS=modal needs MODAL_IMAGE_ID, the processor-only worker image on Modal (tools/modal/build-image.sh)';
    return null;
  }
  const v = sh('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (v.status !== 0 || !v.stdout.trim()) return 'SKIPPED: no Docker daemon answers (`docker info` failed); the worker host tests need Docker running.';
  const i = sh('docker', ['image', 'inspect', TEST_IMAGE, '--format', '{{.Id}}']);
  if (i.status !== 0) return `SKIPPED: the worker image ${TEST_IMAGE} is not built; build it with: docker build -f worker/Dockerfile -t ${TEST_IMAGE} .`;
  return null;
}

/** Names of the containers (running or not) that carry the test prefix. */
export function testContainers(): string[] {
  if (HOST_UNDER_TEST === 'modal') return (modalTool(['list', '--tag', `vf_prefix=${TEST_PREFIX}`]) as { tags: Record<string, string> }[]).map((x) => x.tags.vf_name).filter(Boolean);
  const r = sh('docker', ['ps', '-a', '--filter', `name=^${TEST_PREFIX}`, '--format', '{{.Names}}']);
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(TEST_PREFIX));
}

/** Removes every container carrying the test prefix (and only those). */
export function removeTestContainers(): void {
  if (HOST_UNDER_TEST === 'modal') { modalTool(['terminate', '--tag', `vf_prefix=${TEST_PREFIX}`]); return; }
  const names = testContainers();
  if (names.length) sh('docker', ['rm', '-f', '-v', ...names], 120_000);
}

/** A Docker host for tests: its containers carry the test prefix and run the test image; `destroyAll` ends them. */
export function testHost() {
  const host: WorkerHost = HOST_UNDER_TEST === 'modal' ? new ModalHost() : new DockerHost();
  const started: JobContainer[] = [];
  return {
    host,
    async start(jobId: string, opts: Omit<StartOptions, 'jobId'> = {}) {
      const c = await host.start({ image: TEST_IMAGE, namePrefix: TEST_PREFIX, ...opts, jobId });
      started.push(c);
      return c;
    },
    async destroyAll() {
      await Promise.all(started.splice(0).map((c) => c.destroy()));
      removeTestContainers();
    },
  };
}

/** Runs a shell script in the container as the job's code would run (the job's user, its work folder). */
export function shIn(c: JobContainer, script: string, timeoutMs = 60_000, env?: Record<string, string>): Promise<RunResult> {
  return c.run(['sh', '-c', script], { timeoutMs, env });
}

/** Runs a node script (ES module text, through stdin) in the container. */
export function nodeIn(c: JobContainer, code: string, timeoutMs = 60_000): Promise<RunResult> {
  return c.run(['node', '--input-type=module', '-'], { timeoutMs, stdin: code });
}

/** `docker inspect` of a container, as JSON, or null if it does not exist. */
export function inspect(name: string): any | null {
  if (HOST_UNDER_TEST === 'modal') {
    const [sb] = modalTool(['list', '--tag', `vf_name=${name}`]) as { id: string; tags: Record<string, string> }[];
    return sb ? { Name: name, Id: sb.id, Modal: { tags: sb.tags }, State: { Running: true } } : null;
  }
  const r = sh('docker', ['inspect', name]);
  if (r.status !== 0) return null;
  return JSON.parse(r.stdout)[0];
}

/** The default bridge network's gateway address on this machine. */
export function bridgeGateway(): string {
  const r = sh('docker', ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']);
  return r.stdout.trim() || '172.17.0.1';
}

/** A random string, for markers and planted secrets. */
export const rand = (n = 24) => Array.from({ length: n }, () => 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 56)]).join('');
