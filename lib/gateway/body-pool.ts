// Worker threads that check large request bodies off the event loop (G4-2 of
// docs/verification/credits-gateway-4-2026-12-04.md). Each worker (./body-worker.mjs) runs ./body-check.mjs's
// checkBody on one body at a time; bodies wait in a queue, in order. The body's memory is moved to the worker and back
// (transferred, not copied); the reply is the verdict and a small projection of the body, never the conversation.
//
// A worker that fails (out of memory: each is limited to `heapMb`; or any crash) fails only the body it held, which
// the gateway refuses 503; a new worker takes its place. So a body that would exhaust memory to parse costs a worker,
// not the gateway.
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BodyVerdict } from './body-check.mjs';
import type { JsonLimits } from './json';

const here = (): string => (typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url)));

interface Job { id: number; body: Buffer; length: number; limits: JsonLimits; resolve: (r: { verdict: BodyVerdict; body: Buffer }) => void; reject: (e: Error) => void }
interface Slot { worker: Worker; job: Job | null }

export class BodyCheckPool {
  readonly #size: number;
  readonly #heapMb: number;
  readonly #slots: Slot[] = [];
  readonly #queue: Job[] = [];
  #next = 1;
  #closed = false;

  constructor(opts: { size: number; heapMb?: number }) {
    this.#size = opts.size;
    this.#heapMb = opts.heapMb ?? 1024;
  }

  /** Bodies waiting for a worker or being checked. */
  get load(): number {
    return this.#queue.length + this.#slots.filter((s) => s.job).length;
  }

  /** Checks `body` in a worker. Resolves with the verdict and the body (the same bytes, a new Buffer over them). */
  check(body: Buffer, limits: JsonLimits): Promise<{ verdict: BodyVerdict; body: Buffer }> {
    if (this.#closed) return Promise.reject(new Error('the body check pool is closed'));
    return new Promise((resolve, reject) => {
      this.#queue.push({ id: this.#next++, body, length: body.length, limits, resolve, reject });
      this.#pump();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const j of this.#queue.splice(0)) j.reject(new Error('the gateway is shutting down'));
    await Promise.all(this.#slots.splice(0).map((s) => { s.job?.reject(new Error('the gateway is shutting down')); return s.worker.terminate(); }));
  }

  #pump() {
    while (this.#queue.length) {
      let slot = this.#slots.find((s) => !s.job);
      if (!slot) {
        if (this.#slots.length >= this.#size) return;
        slot = this.#spawn();
      }
      const job = this.#queue.shift()!;
      slot.job = job;
      // Transferred, not copied: the bytes must be the whole of their own ArrayBuffer (a pooled slice is copied once).
      let b = job.body;
      if (b.byteOffset !== 0 || b.buffer.byteLength !== b.length || b.buffer instanceof SharedArrayBuffer) {
        const own = Buffer.allocUnsafeSlow(b.length);
        b.copy(own);
        b = own;
      }
      const ab = b.buffer as ArrayBuffer;
      job.body = Buffer.alloc(0); // the caller's Buffer is detached by the transfer; nothing of it is kept here
      slot.worker.ref();
      slot.worker.postMessage({ id: job.id, buffer: ab, length: b.length, limits: job.limits }, [ab]);
    }
  }

  #spawn(): Slot {
    const worker = new Worker(path.join(here(), 'body-worker.mjs'), {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: this.#heapMb },
    });
    const slot: Slot = { worker, job: null };
    worker.unref();
    worker.on('message', (m: { id: number; buffer: ArrayBuffer; result?: BodyVerdict; error?: string }) => {
      const job = slot.job;
      if (!job || job.id !== m.id) return;
      slot.job = null;
      worker.unref();
      const body = Buffer.from(m.buffer, 0, job.length);
      if (m.result) job.resolve({ verdict: m.result, body });
      else job.reject(new Error(`the body check failed: ${m.error ?? 'unknown'}`));
      this.#pump();
    });
    const fail = (e: Error) => {
      const i = this.#slots.indexOf(slot);
      if (i >= 0) this.#slots.splice(i, 1);
      const job = slot.job;
      slot.job = null;
      job?.reject(new Error(`the body check worker stopped (${e.message.slice(0, 120)})`));
      if (!this.#closed) this.#pump();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => fail(new Error(`exit ${code}`)));
    this.#slots.push(slot);
    return slot;
  }
}
