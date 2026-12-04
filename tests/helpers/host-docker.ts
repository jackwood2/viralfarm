// Helpers for the worker host's tests (lib/host, REQ-TECH-41, 42, 43): whether Docker and the worker image
// are there, a host whose containers carry this file's name prefix, and clean-up of every container the
// tests made (also after a failure). Containers this file did not make are never touched.
import { spawnSync } from 'node:child_process';
import { DockerHost, type JobContainer, type RunResult, type StartOptions } from '../../lib/host';

/** Every container the host tests start is named with this prefix. */
export const TEST_PREFIX = 'vf-test-host-';
/** The worker image as built locally (worker/README.md; tests/req-tech-44.spec.ts builds the same tag). */
export const TEST_IMAGE = process.env.WORKER_TEST_IMAGE || 'viralfarm-worker:test';

function sh(cmd: string, args: string[], timeout = 30_000) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout });
}

/** Null if Docker answers and the image exists; otherwise why the tests are skipped. */
export function hostSkipReason(): string | null {
  const v = sh('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (v.status !== 0 || !v.stdout.trim()) return 'SKIPPED: no Docker daemon answers (`docker info` failed); the worker host tests need Docker running.';
  const i = sh('docker', ['image', 'inspect', TEST_IMAGE, '--format', '{{.Id}}']);
  if (i.status !== 0) return `SKIPPED: the worker image ${TEST_IMAGE} is not built; build it with: docker build -f worker/Dockerfile -t ${TEST_IMAGE} .`;
  return null;
}

/** Names of the containers (running or not) that carry the test prefix. */
export function testContainers(): string[] {
  const r = sh('docker', ['ps', '-a', '--filter', `name=^${TEST_PREFIX}`, '--format', '{{.Names}}']);
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(TEST_PREFIX));
}

/** Removes every container carrying the test prefix (and only those). */
export function removeTestContainers(): void {
  const names = testContainers();
  if (names.length) sh('docker', ['rm', '-f', '-v', ...names], 120_000);
}

/** A Docker host for tests: its containers carry the test prefix and run the test image; `destroyAll` ends them. */
export function testHost() {
  const host = new DockerHost();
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
