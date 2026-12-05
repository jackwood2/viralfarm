// The conversation's record, kept in ViralFarm's storage (REQ-TECH-76): the Postgres implementation of the
// runner contract's SessionRecordStore, which lib/runner adapts to the Agent SDK's SessionStore.
//
// append: one transaction per batch; an entry carrying a `uuid` is kept once however often it is written
// (the SDK's own advice, docs/evidence/agent-sdk.md section 5).
//
// Chaos finding 2 (tests/chaos/findings.ts, db-unreachable): during a database outage the SDK's batches failed, the SDK
// dropped them (its three tries are quick; evidence section 5: "drops the batch, and continues"), LATER batches were
// written once the database answered, and the mark "incomplete" could not be written either (the database was down).
// The record then had a hole where the creator's message was; the next worker resumed from it as if whole (and, the
// record having grown, took the creator's input as delivered), and the agent made a video without the creator's idea.
// Now:
//   - the batches of a project are written strictly in the order given, one at a time (a queue per project). A batch
//     that fails for a reason that may pass (the connection, a time limit, a lock) STAYS at the head of the queue and is
//     tried again with a growing pause; later batches wait behind it. So what the database holds is always a prefix of
//     the conversation, never a record with a hole. `append` answers once its batch is written; if it is not written
//     within appendWaitMs it answers with an error (the SDK logs mirror_error) but the batch is still written, in order,
//     when the database answers. The SDK's retry of the same batch is recognised and not queued twice.
//   - a batch the database refuses for good (a data error, a trigger) is given up at once: the failure is raised to the
//     team (an `alerts` row, kind session_record_write_failed), the record marked incomplete, and append throws (the
//     agent is not stopped: evidence section 5). Then the next batches go on.
//   - flush(projectId, ms): the worker waits for the queue at the end of a turn; what is still unwritten then is given up
//     and the record marked incomplete (raised), so the next turn does not resume from it as if whole (REQ-TECH-75: a
//     new conversation is started from the saved files, told what was being done). drop(projectId): the lease was lost
//     (another worker owns the record): the unwritten batches are given up without writing anything.
//   - load checks the record's continuity: every entry that names its parent (the SDK's `parentUuid`) must follow an
//     entry with that uuid; a record with a hole is refused (RecordIncomplete), so the runner falls back to the recap.
//
// load: the record's entries in the order written, or null when nothing was ever written for the session.
import type pg from 'pg';
import { isUuid, raiseAlert } from './db';
import type { SessionRecordStore } from './types';

export interface PostgresSessionRecordStoreOptions {
  /** Where an alert goes when even the alert cannot be written. */
  onAlertFailed?: (detail: Record<string, unknown>, error: unknown) => void;
  /** Told when a batch has to wait for the database, is written late, or is given up. */
  log?: (e: Record<string, unknown>) => void;
  /** How long append waits for its batch before answering with an error (the batch stays queued). Default 5,000 ms. */
  appendWaitMs?: number;
  /** The first pause before a batch is tried again, doubled each time up to retryMaxMs. Defaults 250 and 5,000 ms. */
  retryFirstMs?: number;
  retryMaxMs?: number;
  /** A batch still unwritten this long after it arrived is given up (and the record marked). Default 15 minutes. */
  giveUpAfterMs?: number;
}

/** The record of a conversation has a hole: it is not resumed from (REQ-TECH-75: the recap instead). */
export class RecordIncomplete extends Error {
  constructor(message: string) { super(message); this.name = 'RecordIncomplete'; }
}

interface Batch {
  sessionId: string;
  entries: unknown[];
  json: string;
  since: number;
  tries: number;
  state: 'queued' | 'written' | 'given_up';
  error: unknown;
  waiters: (() => void)[];
}

interface Queue { batches: Batch[]; running: boolean; wake: (() => void) | null }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Takes this batch out of the queue (not merely the head: drop() or flush() may have replaced the list meanwhile). */
const remove = (q: Queue, b: Batch) => { const i = q.batches.indexOf(b); if (i >= 0) q.batches.splice(i, 1); };

export class PostgresSessionRecordStore implements SessionRecordStore {
  private readonly queues = new Map<string, Queue>();
  private readonly appendWaitMs: number;
  private readonly retryFirstMs: number;
  private readonly retryMaxMs: number;
  private readonly giveUpAfterMs: number;

  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: PostgresSessionRecordStoreOptions = {},
  ) {
    this.appendWaitMs = opts.appendWaitMs ?? 5_000;
    this.retryFirstMs = Math.max(1, opts.retryFirstMs ?? 250);
    this.retryMaxMs = Math.max(this.retryFirstMs, opts.retryMaxMs ?? 5_000);
    this.giveUpAfterMs = opts.giveUpAfterMs ?? 15 * 60_000;
  }

  async append(projectId: string, sessionId: string, entries: unknown[]): Promise<void> {
    check(projectId, sessionId);
    if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
    if (entries.length === 0) return;
    const json = JSON.stringify(entries);
    const q = this.queue(projectId);
    // The SDK tries a failed batch again (three tries): the same batch still queued is not queued twice.
    let b = q.batches.find((x) => x.state === 'queued' && x.sessionId === sessionId && x.json === json);
    if (!b) {
      b = { sessionId, entries, json, since: Date.now(), tries: 0, state: 'queued', error: null, waiters: [] };
      q.batches.push(b);
      this.pump(projectId, q);
    }
    const batch = b;
    await new Promise<void>((resolve) => {
      if (batch.state !== 'queued') return resolve();
      const t = setTimeout(done, this.appendWaitMs);
      function done() { clearTimeout(t); resolve(); }
      batch.waiters.push(done);
    });
    if (batch.state === 'written') return;
    if (batch.state === 'given_up') throw batch.error ?? new Error('the batch of the conversation\'s record was given up');
    throw new Error('the conversation\'s record could not be written yet: the batch is kept and will be written, in order, when the database answers');
  }

  /** Batches of the project not written yet (being retried). */
  pending(projectId: string): number {
    return this.queues.get(projectId)?.batches.filter((b) => b.state === 'queued').length ?? 0;
  }

  async flush(projectId: string, timeoutMs: number): Promise<boolean> {
    const q = this.queues.get(projectId);
    if (!q || q.batches.length === 0) return true;
    const end = Date.now() + Math.max(0, timeoutMs);
    while (q.batches.some((b) => b.state === 'queued') && Date.now() < end) {
      q.wake?.(); // try now rather than at the end of a long pause
      await sleep(Math.min(100, Math.max(1, end - Date.now())));
    }
    const left = q.batches.filter((b) => b.state === 'queued');
    if (!left.length) return true;
    // Given up: the record holds a prefix of the conversation; it is marked so it is not resumed from as if whole.
    const sessions = new Map<string, number>();
    for (const b of left) { sessions.set(b.sessionId, (sessions.get(b.sessionId) ?? 0) + b.entries.length); this.settle(b, 'given_up', new Error('not written by the end of the turn')); }
    q.batches = q.batches.filter((b) => b.state === 'queued');
    for (const [sessionId, n] of sessions) {
      this.opts.log?.({ event: 'session.record_given_up', projectId, sessionId, entries: n, why: 'not written by the end of the turn' });
      await this.raise(projectId, sessionId, n, new Error(`the database did not take ${n} entries by the end of the turn`), { retries: 4 });
    }
    return false;
  }

  drop(projectId: string, why: string): void {
    const q = this.queues.get(projectId);
    if (!q) return;
    const left = q.batches.filter((b) => b.state === 'queued');
    for (const b of left) this.settle(b, 'given_up', new Error(`dropped: ${why}`));
    q.batches = [];
    q.wake?.();
    if (left.length) this.opts.log?.({ event: 'session.record_dropped', projectId, batches: left.length, why });
  }

  async load(projectId: string, sessionId: string): Promise<unknown[] | null> {
    check(projectId, sessionId);
    const { rows } = await this.pool.query(
      `select entry from public.project_session_entries where project_id = $1 and session_id = $2 order by seq`,
      [projectId, sessionId],
    );
    if (!rows.length) return null;
    const entries = rows.map((r) => r.entry);
    const gap = recordGap(entries);
    if (gap) throw new RecordIncomplete(`the conversation's record has a hole: ${gap}`);
    return entries;
  }

  private queue(projectId: string): Queue {
    let q = this.queues.get(projectId);
    if (!q) { q = { batches: [], running: false, wake: null }; this.queues.set(projectId, q); }
    return q;
  }

  private settle(b: Batch, state: 'written' | 'given_up', error: unknown = null): void {
    if (b.state !== 'queued') return;
    b.state = state;
    b.error = error;
    for (const w of b.waiters.splice(0)) w();
  }

  /** Writes the project's batches one at a time, in order; a batch that may pass waits at the head and is tried again. */
  private pump(projectId: string, q: Queue): void {
    if (q.running) return;
    q.running = true;
    void (async () => {
      let pause = this.retryFirstMs;
      try {
        for (;;) {
          const b = q.batches[0];
          if (!b) break;
          if (b.state !== 'queued') { remove(q, b); continue; }
          try {
            await this.write(projectId, b);
            if (b.tries > 0) this.opts.log?.({ event: 'session.record_written_late', projectId, sessionId: b.sessionId, tries: b.tries + 1, ms: Date.now() - b.since });
            this.settle(b, 'written');
            remove(q, b);
            pause = this.retryFirstMs;
            continue;
          } catch (e) {
            b.tries += 1;
            if (!mayPass(e) || Date.now() - b.since > this.giveUpAfterMs) {
              // Refused for good (or for too long): raised, the record marked incomplete; the next batches go on.
              this.settle(b, 'given_up', e);
              remove(q, b);
              await this.raise(projectId, b.sessionId, b.entries.length, e, { retries: mayPass(e) ? 4 : 0 });
              continue;
            }
            if (b.tries === 1) this.opts.log?.({ event: 'session.record_waiting', projectId, sessionId: b.sessionId, error: String((e as Error)?.message ?? e).slice(0, 200) });
            await new Promise<void>((r) => { const t = setTimeout(go, pause); function go() { clearTimeout(t); q.wake = null; r(); } q.wake = go; });
            pause = Math.min(this.retryMaxMs, pause * 2);
          }
        }
      } finally {
        q.running = false;
        if (q.batches.length) this.pump(projectId, q);
        else if (this.queues.get(projectId) === q) this.queues.delete(projectId);
      }
    })();
  }

  private async write(projectId: string, b: Batch): Promise<void> {
    const client = await this.pool.connect();
    let broken: unknown = null;
    try {
      await client.query('begin');
      await client.query(
        `insert into public.project_sessions (project_id, session_id) values ($1, $2) on conflict do nothing`,
        [projectId, b.sessionId],
      );
      for (const entry of b.entries) {
        const u = entryUuid(entry);
        await client.query(
          `insert into public.project_session_entries (project_id, session_id, entry_uuid, entry) values ($1, $2, $3, $4::jsonb)
           on conflict (project_id, session_id, entry_uuid) where entry_uuid is not null do nothing`,
          [projectId, b.sessionId, u, JSON.stringify(entry)],
        );
      }
      await client.query('commit');
    } catch (e) {
      broken = e;
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      // A connection that failed is not given back to the pool (released with the error: it is closed).
      client.release(broken && mayPass(broken) ? (broken as Error) : undefined);
    }
  }

  private async raise(projectId: string, sessionId: string, entries: number, error: unknown, o: { retries: number } = { retries: 0 }): Promise<void> {
    const detail = { projectId, sessionId, entriesLost: entries, error: String((error as Error)?.message ?? error).slice(0, 500) };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.pool.query(
          `insert into public.project_sessions (project_id, session_id, incomplete, write_failures) values ($1, $2, true, 1)
           on conflict (project_id, session_id) do update set incomplete = true, write_failures = project_sessions.write_failures + 1`,
          [projectId, sessionId],
        );
        break;
      } catch (e) {
        if (attempt >= o.retries) { this.opts.log?.({ event: 'session.mark_failed', projectId, sessionId, error: String((e as Error)?.message ?? e).slice(0, 200) }); break; }
        await sleep(this.retryFirstMs * 2 ** attempt);
      }
    }
    try {
      await raiseAlert(this.pool, 'session_record_write_failed', detail);
    } catch (e) {
      this.opts.onAlertFailed?.(detail, e);
    }
  }
}

/**
 * Whether a database error may pass if the same write is tried again: no SQLSTATE (the connection failed, a time limit
 * to connect), a connection class (08), insufficient resources (53), an operator intervention such as a restart (57P),
 * a system error (58), a serialization failure or deadlock (40001, 40P01), a lock not available (55P03), a statement
 * cancelled by its time limit (57014). Anything else (a data error, a constraint, a trigger's refusal) is for good.
 */
export function mayPass(e: unknown): boolean {
  if (/after calling end on the pool/.test(String((e as Error)?.message ?? ''))) return false; // this process is stopping
  const code = (e as { code?: unknown })?.code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return true;
  return /^(08|53|57P|58)/.test(code) || ['40001', '40P01', '55P03', '57014'].includes(code);
}

/**
 * The record's continuity (chaos finding 2): every entry that names its parent (the Agent SDK's `parentUuid`) must come
 * after an entry with that uuid. Returns what is wrong, or null when the record is whole as far as can be told. (A
 * record cut short at its END cannot be told from a whole one; the writing order above keeps every record a prefix.)
 */
export function recordGap(entries: unknown[]): string | null {
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as { uuid?: unknown; parentUuid?: unknown; type?: unknown } | null;
    const parent = e && typeof e === 'object' ? e.parentUuid : undefined;
    if (typeof parent === 'string' && parent && !seen.has(parent)) {
      return `entry ${i + 1} of ${entries.length} (${typeof e?.type === 'string' ? e.type.slice(0, 40) : 'no type'}) follows an entry that is not in the record`;
    }
    if (e && typeof e === 'object' && typeof e.uuid === 'string') seen.add(e.uuid);
  }
  return null;
}

function check(projectId: string, sessionId: string): void {
  if (!isUuid(projectId)) throw new TypeError('projectId must be a UUID');
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw new TypeError('sessionId must be a non-empty string');
}

function entryUuid(entry: unknown): string | null {
  const u = entry && typeof entry === 'object' ? (entry as { uuid?: unknown }).uuid : undefined;
  return typeof u === 'string' && u.length > 0 && u.length <= 200 ? u : null;
}

/**
 * Whether the record of a session can be resumed: it exists, holds entries, was never marked incomplete,
 * and loads whole (no hole: recordGap). A load that throws counts as "cannot" (REQ-TECH-75: a new conversation is
 * started instead).
 */
export async function sessionResumable(
  db: pg.Pool,
  store: SessionRecordStore,
  projectId: string,
  sessionId: string,
): Promise<{ resumable: true } | { resumable: false; why: string }> {
  const s = await db.query(`select incomplete from public.project_sessions where project_id = $1 and session_id = $2`, [projectId, sessionId]);
  if (s.rows[0]?.incomplete) return { resumable: false, why: 'a write of the record failed, so it may be missing entries' };
  try {
    const entries = await store.load(projectId, sessionId);
    if (!entries || entries.length === 0) return { resumable: false, why: 'no record of the conversation is stored' };
    const gap = recordGap(entries);
    if (gap) return { resumable: false, why: `the record has a hole: ${gap}` };
    return { resumable: true };
  } catch (e) {
    return { resumable: false, why: `the record could not be read: ${String((e as Error)?.message ?? e).slice(0, 300)}` };
  }
}
