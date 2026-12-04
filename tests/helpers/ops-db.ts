// Test helper for the watching-the-system tests (tests/req-tech-61 … 66, lib/ops).
//
// Builds on tests/helpers/ledger-db.ts and jobs-db.ts: the throwaway database, the creators, the fake
// workers. Adds: playing a role (a creator's session, or an API role), a local HTTP server that stands
// in for ALERT_WEBHOOK_URL (accepting, failing, slow or redirecting, switchable mid-test), a virtual
// clock for the scheduler, and the ops config tests use.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import type { LedgerTestDb } from './ledger-db';
import { loadOpsConfig, type OpsConfig, type SchedulerClock } from '../../lib/ops';

/** The ops config for tests: no address from the environment, short back-off, a 1 h warning. */
export function opsTestConfig(over: Partial<OpsConfig> = {}): OpsConfig {
  return { ...loadOpsConfig({}), alertRetryBaseSeconds: 30, alertRetryMaxSeconds: 600, alertDeliveryTimeoutMs: 2000, ...over };
}

/**
 * Runs fn on a fresh connection inside a transaction as `role`; for 'authenticated', as the creator
 * whose auth user is `userId` (the Supabase shim's auth.uid() reads it). Always rolled back.
 */
export async function asRole<T>(db: LedgerTestDb, role: 'anon' | 'authenticated' | 'service_role', fn: (c: pg.Client) => Promise<T>, userId?: string): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${role}`);
    if (userId) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => {});
    await c.end();
  }
}

/** The error code a statement fails with as that role, or 'ok'. */
export async function codeAs(db: LedgerTestDb, role: 'anon' | 'authenticated' | 'service_role', sql: string, params: unknown[] = [], userId?: string): Promise<string> {
  return asRole(
    db,
    role,
    async (c) => {
      try {
        await c.query(sql, params);
        return 'ok';
      } catch (e) {
        return (e as { code?: string }).code ?? 'error';
      }
    },
    userId,
  );
}

export type HookMode =
  | { kind: 'accept'; status?: number }
  | { kind: 'fail'; status?: number }
  | { kind: 'slow'; ms: number }
  | { kind: 'redirect'; to: string; status?: number };

export interface HookServer {
  url: string;
  /** Every request received, in order, with its parsed body. */
  received: { method: string; body: unknown; raw: string; mode: HookMode['kind'] }[];
  /** What the server does with the next requests. */
  mode: HookMode;
  /** Modes used for the next requests, one each, before falling back to `mode`. */
  queue: HookMode[];
  /** If set and it returns a status for a body, that request is refused with it, whatever the mode (an
   * address that always refuses one particular alert). */
  refuse?: (body: unknown) => number | undefined;
  close(): Promise<void>;
}

/** A local stand-in for the alert address, on 127.0.0.1 and a free port. */
export async function startHookServer(initial: HookMode = { kind: 'accept' }): Promise<HookServer> {
  const state: Omit<HookServer, 'url' | 'close'> = { received: [], mode: initial, queue: [] };
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const refusedWith = state.refuse?.(body);
      const mode: HookMode = refusedWith !== undefined ? { kind: 'fail', status: refusedWith } : state.queue.shift() ?? state.mode;
      state.received.push({ method: req.method ?? '', body, raw, mode: mode.kind });
      switch (mode.kind) {
        case 'accept':
          res.writeHead(mode.status ?? 200, { 'content-type': 'text/plain' }).end('ok: a reply the sender must never store');
          return;
        case 'fail':
          res.writeHead(mode.status ?? 503, { 'content-type': 'text/plain' }).end('down: sk-ant-THISISAREPLYTHATMUSTNOTBESTORED0000');
          return;
        case 'slow':
          setTimeout(() => res.writeHead(200).end('late'), mode.ms).unref();
          return;
        case 'redirect':
          res.writeHead(mode.status ?? 302, { location: mode.to }).end();
          return;
      }
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const out = state as HookServer;
  out.url = `http://127.0.0.1:${port}/hook`;
  out.close = () =>
    new Promise<void>((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    });
  return out;
}

/**
 * A clock for the scheduler that never really sleeps: sleep() moves time on at once (after letting
 * pending I/O run), and aborts `controller` once time reaches `until`.
 */
export class VirtualClock implements SchedulerClock {
  private t: number;
  readonly sleeps: number[] = [];
  constructor(
    start: Date,
    private readonly stopAt?: { until: Date; controller: AbortController },
  ) {
    this.t = start.getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(seconds: number): void {
    this.t += seconds * 1000;
  }
  async sleep(ms: number, signal: AbortSignal): Promise<void> {
    await new Promise((r) => setImmediate(r));
    if (signal.aborted) return;
    this.sleeps.push(ms);
    this.t += ms;
    if (this.stopAt && this.t >= this.stopAt.until.getTime()) this.stopAt.controller.abort();
  }
}

/** Every heartbeat row, oldest first. */
export async function taskRuns(db: pg.Pool): Promise<{ task: string; scheduler_id: string; started_at: Date; finished_at: Date; ok: boolean; error: string | null; summary: Record<string, unknown> }[]> {
  const r = await db.query(`select task, scheduler_id, started_at, finished_at, ok, error, summary from public.ops_task_runs order by started_at, id`);
  return r.rows;
}
