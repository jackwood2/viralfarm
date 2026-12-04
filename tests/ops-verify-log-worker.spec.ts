// Verifier, phase 3 (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md): REQ-TECH-65 for the
// worker's log lines.
//
// REQ-TECH-65: "Every log line the workers, the scheduler and the control plane write is one JSON object
// ... No log line contains a credential, a creator's idea text, or a provider's full reply."
// lib/ops/log.ts (createLogger) keeps those out; but the worker (lib/pipeline/worker.ts) does not use it.
// It writes through lib/pipeline/log.ts's jsonLog, and its "stage failed" line carries the failure's
// error text (errorText: the error's message, up to 300 characters, with no credential check).
//
// No Docker: the screen stage's runner is replaced (WorkerDeps.runners) by one that fails the way a
// provider call fails, with the provider's reply (carrying a key) in the error message. The host, the
// agent and the voice are never reached. What reaches standard output is captured as written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { createJob, readJob } from '../lib/jobs';
import { runNextStage, type WorkerDeps } from '../lib/pipeline';

let t: LedgerTestDb;
const KEY = 'sk-ant-api03-' + 'Q'.repeat(40);
const IDEA = 'a hamster that doubles every hour on a beach at night';

beforeAll(async () => {
  t = await createLedgerTestDb('opsv3logworker', { poolSize: 4 });
});
afterAll(async () => t?.drop());

async function captureStdout<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const original = process.stdout.write.bind(process.stdout);
  const out: string[] = [];
  (process.stdout as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
  };
  try {
    const value = await fn();
    return { value, lines: out.join('').split('\n').filter((l) => l.trim() !== '') };
  } finally {
    (process.stdout as unknown as { write: unknown }).write = original;
  }
}

describe('verify3: the worker\'s own log lines (REQ-TECH-65)', () => {
  it('FAULT (REQ-TECH-65): a stage that fails with a provider\'s reply in its error puts that reply, key and idea included, into the worker\'s log line', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 1000 });
    const job = await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' });
    const deps = {
      db: t.pool,
      store: {} as WorkerDeps['store'],
      host: {} as WorkerDeps['host'],
      agent: {} as WorkerDeps['agent'],
      voice: {} as WorkerDeps['voice'],
      workerId: 'worker-v3',
      jobsConfig: jobsTestConfig({ leaseSeconds: 600, maxConcurrentJobs: 5 }),
      runners: {
        screen: async () => {
          throw new Error(`provider replied 401 {"error":"invalid x-api-key ${KEY}","echo":"${IDEA}"}`);
        },
      },
    } as WorkerDeps;
    const { value, lines } = await captureStdout(() => runNextStage(deps, { onlyJobId: job.id }));
    expect(value?.outcome).toBe('failed');
    expect((await readJob(t.pool, job.id))!.attemptsAtStage).toBe(1);
    const mine = lines.filter((l) => l.includes(job.id));
    expect(mine.length).toBeGreaterThan(0);
    for (const l of mine) expect(() => JSON.parse(l)).not.toThrow();
    const leaked = mine.filter((l) => l.includes(KEY) || l.includes(IDEA));
    console.log('[ops-verify] worker lines that leak:', leaked.length, leaked.map((l) => l.slice(0, 160)));
    expect(leaked).toEqual([]);
  });
});
