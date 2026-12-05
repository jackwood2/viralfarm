// Chaos finding 5: each program says it is alive. Every few seconds a program writes its heartbeat (which program, which
// instance, when it started, when it last beat, how far its own clock is from the database's, what it is doing) to
// public.program_heartbeats (supabase/migrations/20261205150500_program_heartbeats.sql); a normal stop marks the row
// stopped. The scheduler's watch_programs task (./watch.ts) turns missing, dead, skewed or failing programs into alerts.
// A heartbeat that cannot be written (the database away) is retried at the next beat and never stops the program; the
// program's own health reading (`ok()`) says whether the last beat was written.
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type pg from 'pg';
import { noteConnectionFailure, takeConnectionFailures } from '../db';

export interface HeartbeatOptions {
  /** The program: web, worker, scheduler (lower case, digits, - and _). */
  program: string;
  /** This instance; default <host>/<pid>/<random>. */
  instance?: string;
  /** How often to beat; default HEARTBEAT_SECONDS (5). */
  everyMs?: number;
  /** What the program is doing now (small: at most a few hundred bytes of JSON). */
  doing?: () => Record<string, unknown>;
  /** Told when a beat could not be written (once per run of failures) and when beats are written again. */
  log?: (e: { event: 'heartbeat_failed' | 'heartbeat_again'; error?: string }) => void;
  /** The program's clock (default Date.now): sent with each beat so the database can tell how far it is off. */
  now?: () => number;
}

export interface Heartbeat {
  readonly instance: string;
  /** True when the last beat was written. */
  ok(): boolean;
  /** Writes one beat now (also done every everyMs). Never throws. */
  beat(): Promise<boolean>;
  /** Stops beating; `clean`: a normal stop, the row is marked stopped (no alert). */
  stop(clean: boolean): Promise<void>;
}

/** HEARTBEAT_SECONDS: how often each program beats. Default 5 (a placeholder). */
export function heartbeatEveryMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.HEARTBEAT_SECONDS?.trim();
  if (!raw) return 5_000;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > 300) throw new Error('HEARTBEAT_SECONDS must be a whole number from 1 to 300');
  return n * 1000;
}

export function startHeartbeat(db: pg.Pool, o: HeartbeatOptions): Heartbeat {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(o.program)) throw new Error('heartbeat: program must be lower case letters, digits, - or _');
  const instance = (o.instance ?? `${os.hostname().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)}/${process.pid}/${randomUUID().slice(0, 8)}`).slice(0, 200);
  const every = o.everyMs ?? heartbeatEveryMs();
  const now = o.now ?? Date.now;
  const startedAt = new Date(now());
  let lastOk = false;
  let failing = false;
  let stopped = false;
  let inFlight: Promise<boolean> | null = null;

  const write = async (): Promise<boolean> => {
    let doing: Record<string, unknown> = {};
    try { doing = o.doing?.() ?? {}; } catch { doing = {}; }
    let json = JSON.stringify(doing);
    if (json.length > 4000) json = JSON.stringify({ truncated: true });
    try {
      await db.query(
        `insert into public.program_heartbeats (program, instance, started_at, beat_at, clock_skew_ms, doing)
         values ($1, $2, $3, now(), $4::bigint - floor(extract(epoch from clock_timestamp()) * 1000)::bigint, $5::jsonb)
         on conflict (program, instance) do update set beat_at = now(), clock_skew_ms = excluded.clock_skew_ms, doing = excluded.doing, stopped_at = null`,
        [o.program, instance, startedAt, Math.round(now()), json],
      );
      lastOk = true;
      if (failing) { failing = false; o.log?.({ event: 'heartbeat_again' }); }
      // Connections to the database failed since the last beat (lib/db counts them): the database was away. Told once
      // for all programs (no second such alert within 2 minutes), now that it answers.
      // One connection closed alone (a pooler ending an idle connection) is not an outage: two or more are.
      const lost = takeConnectionFailures();
      if (lost && lost.count >= 2) {
        await db.query(
          `insert into public.alerts (kind, detail)
           select 'database_unreachable', $1::jsonb
            where not exists (select 1 from public.alerts where kind = 'database_unreachable' and created_at > now() - interval '2 minutes')`,
          [JSON.stringify({ program: o.program, instance, failures: lost.count, firstFailureAt: new Date(lost.firstAt).toISOString(), lastFailureAt: new Date(lost.lastAt).toISOString() })],
        ).catch(() => { noteConnectionFailure(); });
      }
      return true;
    } catch (e) {
      lastOk = false;
      noteConnectionFailure();
      if (!failing) { failing = true; o.log?.({ event: 'heartbeat_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }); }
      return false;
    }
  };
  const beat = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(lastOk);
    if (!inFlight) inFlight = write().finally(() => { inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => void beat(), every);
  timer.unref?.();
  void beat();
  return {
    instance,
    ok: () => lastOk,
    beat,
    async stop(clean: boolean) {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await inFlight?.catch(() => {});
      if (!clean) return;
      try {
        await db.query(`update public.program_heartbeats set stopped_at = now(), beat_at = now() where program = $1 and instance = $2`, [o.program, instance]);
      } catch { /* the watch will report it as died: better a false alarm than none */ }
    },
  };
}
