// RENDER_MAX_CONCURRENT shared by every worker process on every machine (REQ-TECH-89: "At most RENDER_MAX_CONCURRENT
// render containers run at once (the provider's plan allows a fixed number of graphics cards); further renders wait in
// order"). Through Postgres: supabase/migrations/20261205080000_render_slots.sql (render_slot_claims and
// render_slots_private.take / leave). Used by lib/render when RENDER_MAX_CONCURRENT is set and RENDER_SLOTS is not
// `process` (./config.ts); ./slots.ts (one process) otherwise.
//
//   - A render asks with a ticket: a row in line. Every RENDER_SLOT_POLL_MS it asks again (which renews its lease); the
//     first in line gets a slot when fewer than the limit are held. Waiting costs nothing: the block clock has not begun.
//   - A slot is held while its holder renews the lease (every sixth of RENDER_SLOT_LEASE_SECONDS) and given back when the
//     render's container is gone. A holder or waiter whose process crashed stops renewing: its row expires and the next
//     ask deletes it, so its slot comes back within the lease.
//   - A waiter leaves cleanly (its row deleted, the line moves on): when its turn stops, when its time (RENDER_TIMEOUT_MS)
//     runs out, and when its creator can no longer pay a block (`stillWanted` says why; asked at every poll).
//
// What it does not bound: a holder cut off from the database for longer than the lease while its container still runs
// (its slot is then given to another and one more render than the limit may run until it ends; on Modal the extra
// Sandbox waits for a card or fails `gpu-unavailable`). The lease is therefore long (placeholder 150 s, above Modal's
// default container lease of 120 s + 5, so a crashed holder's orphaned Sandbox has ended before its slot comes back).
import { randomUUID } from 'node:crypto';
import { modalOwner } from '../host';
import { SlotWaitError } from './slots';

export interface SlotsDb { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

export interface SharedSlotsOptions {
  /** Which count (default `render`). */
  pool?: string;
  leaseSeconds: number;
  pollMs: number;
  /** Who asks (default: this process, as lib/host names a Sandbox's owner). */
  holder?: string;
}

export interface SharedAcquire {
  max: number;
  maxWaitMs: number;
  signal?: AbortSignal;
  creatorId?: string;
  projectId?: string;
  /** Asked at every poll while waiting: null to go on waiting, or why to leave (the creator cannot pay a block). */
  stillWanted?: () => Promise<string | null>;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(done, Math.max(0, ms));
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

export class SharedRenderSlots {
  readonly pool: string;
  private readonly holder: string;

  constructor(private readonly db: SlotsDb, private readonly o: SharedSlotsOptions) {
    this.pool = o.pool ?? 'render';
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(this.pool)) throw new Error(`a slot pool is lower-case letters, digits and _, not ${JSON.stringify(this.pool)}`);
    this.holder = o.holder ?? modalOwner();
  }

  private async take(ticket: string, max: number, ask: boolean, a?: SharedAcquire): Promise<{ state: 'granted' | 'waiting' | 'gone'; ahead: number; held: number }> {
    const { rows } = await this.db.query(
      `select state, ahead, held from render_slots_private.take($1, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8)`,
      [this.pool, ticket, this.holder, max, this.o.leaseSeconds, a?.creatorId ?? null, a?.projectId ?? null, ask],
    );
    const r = rows[0] as { state: 'granted' | 'waiting' | 'gone'; ahead: number; held: number };
    return { state: r.state, ahead: Number(r.ahead), held: Number(r.held) };
  }

  private async leave(ticket: string): Promise<void> {
    await this.db.query(`select render_slots_private.leave($1::uuid)`, [ticket]);
  }

  /** Renders holding a slot of this pool now (every process). */
  async held(): Promise<number> {
    const { rows } = await this.db.query(`select count(*)::int as n from public.render_slot_claims where pool = $1 and granted_at is not null and expires_at >= now()`, [this.pool]);
    return Number(rows[0].n);
  }

  /**
   * Waits in line for a slot. Resolves to the release (call it once the render's container is gone; safe twice).
   * Rejects with SlotWaitError: `timeout`, `aborted`, or `credits` (stillWanted gave a reason); the row is gone then.
   */
  async acquire(a: SharedAcquire): Promise<() => Promise<void>> {
    const ticket = randomUUID();
    const deadline = Date.now() + Math.max(0, a.maxWaitMs);
    if (a.signal?.aborted) throw new SlotWaitError('aborted', 'the turn was stopped before the render started');
    let r = await this.take(ticket, a.max, true, a);
    try {
      while (r.state !== 'granted') {
        if (r.state === 'gone') {
          // the row expired while this process could not renew it (held up past the lease): ask again, at the end
          r = await this.take(ticket, a.max, true, a);
          continue;
        }
        if (a.signal?.aborted) throw new SlotWaitError('aborted', 'the turn was stopped while the render waited for a free render slot');
        if (Date.now() >= deadline) throw new SlotWaitError('timeout', `no render slot came free within ${Math.round(a.maxWaitMs / 1000)} s (${r.held} render(s) running of RENDER_MAX_CONCURRENT ${a.max}, ${r.ahead} ahead in line)`);
        const why = a.stillWanted ? await a.stillWanted() : null;
        if (why) throw new SlotWaitError('credits', why);
        await sleep(Math.min(this.o.pollMs, Math.max(0, deadline - Date.now())), a.signal);
        if (a.signal?.aborted) continue;
        r = await this.take(ticket, a.max, false, a);
      }
    } catch (e) {
      await this.leave(ticket).catch(() => undefined);
      throw e;
    }
    // held: the lease renewed until released
    const every = Math.max(200, Math.floor((this.o.leaseSeconds * 1000) / 6));
    const timer = setInterval(() => { void this.take(ticket, a.max, false).catch(() => undefined); }, every);
    timer.unref?.();
    let released: Promise<void> | null = null;
    return () => (released ??= (async () => {
      clearInterval(timer);
      await this.leave(ticket).catch(() => undefined);
    })());
  }
}
