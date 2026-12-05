// REQ-PROD-80's last gap: a voice attempt left open by our own process dying (decisions 98, 99, 108). The voice tool
// (./tool.ts) raises voice_unconfirmed itself when it SEES an attempt end without an answer; when the process dies while
// the request is in flight, nothing would. So every charge the tool takes is recorded, BEFORE it is taken, as an attempt
// "awaiting the provider's answer" (public.voice_attempts, supabase/migrations/20261205140000_voice_attempts.sql), and
// settled once when the tool knows how the charge ended. An attempt still awaiting after VOICE_UNCONFIRMED_AFTER_SECONDS
// is raised by lib/ops' scheduled task raise_voice_unconfirmed (raiseUnansweredVoiceAttempts below): one
// voice_unconfirmed alert naming the creator, the project and the amount, written in the same transaction that settles
// the row, so exactly once however many schedulers run.
//
// States: awaiting_answer (open), answered (a voice came back: billed), returned (known not billed: the charge was given
// back), not_charged (no charge was taken), unconfirmed (an alert about an unknown outcome was raised, by the tool or the
// scheduler), return_failed (the charge should have been given back but the database refused: voice_charge_not_returned
// was raised).
import type pg from 'pg';

/** Anything that runs a query (a pg Pool or Client, lib/credits' Db). */
type Db = { query(sql: string, params?: unknown[]): Promise<{ rowCount?: number | null }> };

export type AttemptEnd = 'answered' | 'returned' | 'not_charged' | 'unconfirmed' | 'return_failed';

export interface OpenAttempt {
  creatorId: string; projectId: string; turnId: string;
  /** The idempotency key the charge is taken under (credit_entries.idempotency_key). */
  chargeKey: string;
  characters: number;
  usdMicros: number;
}

/** Records the attempt as awaiting the provider's answer. Called BEFORE the charge; throws if it cannot be written. */
export async function openVoiceAttempt(db: Db, a: OpenAttempt): Promise<void> {
  await db.query(
    `insert into public.voice_attempts (creator_id, project_id, turn_id, charge_key, characters, provider_cost_usd_micros) values ($1, $2, $3, $4, $5, $6)`,
    [a.creatorId, a.projectId, a.turnId.slice(0, 200), a.chargeKey, a.characters, a.usdMicros],
  );
}

/**
 * Settles the attempt once. True if it was awaiting and is now settled by this call; false if it was already settled
 * (the scheduler raised it first: the caller must not raise it again). Throws if the database fails.
 */
export async function settleVoiceAttempt(db: Db, chargeKey: string, end: AttemptEnd): Promise<boolean> {
  const r = await db.query(
    `update public.voice_attempts set state = $2, settled_at = now(), settled_by = 'tool' where charge_key = $1 and state = 'awaiting_answer'`,
    [chargeKey, end],
  );
  return (r.rowCount ?? 0) === 1;
}

/** The default of VOICE_UNCONFIRMED_AFTER_SECONDS: a placeholder, longer than any attempt the tool can be waiting on at
 * the default settings (VOICE_REQUEST_TIMEOUT_MS 60 s per request, VOICE_RETRIES requests under one charge). */
export const PLACEHOLDER_VOICE_UNCONFIRMED_AFTER_SECONDS = 15 * 60;

export interface RaisedAttempt { attemptId: number; creatorId: string; projectId: string; entryId: number; microCredits: number; providerCostUsdMicros: number }

/**
 * REQ-PROD-80: every attempt still awaiting the provider's answer `afterSeconds` after it was opened (the database's
 * clock) is settled, each in its own transaction under a row lock (SKIP LOCKED: two schedulers never take the same):
 *   - its charge was never taken (no entry under its key): not_charged, no alert;
 *   - its charge was given back (a voice_return names it): returned, no alert;
 *   - otherwise its charge stands: unconfirmed, and ONE voice_unconfirmed alert with the creator, the project, the
 *     turn, the entry and the amount, in the same transaction.
 * At most `limit` a run. Returns the alerts raised.
 */
export async function raiseUnansweredVoiceAttempts(db: pg.Pool, o: { afterSeconds: number; limit?: number }): Promise<{ raised: RaisedAttempt[]; quiet: number }> {
  if (!Number.isFinite(o.afterSeconds) || o.afterSeconds < 0) throw new Error('afterSeconds must be a number of seconds, at least 0');
  const limit = o.limit ?? 100;
  const raised: RaisedAttempt[] = [];
  let quiet = 0;
  for (let i = 0; i < limit; i++) {
    const c = await db.connect();
    let done = false;
    try {
      await c.query('begin');
      const { rows } = await c.query(
        `select a.id, a.creator_id, a.project_id, a.turn_id, a.charge_key, a.characters, a.provider_cost_usd_micros as usd,
                e.id as entry_id, e.micro_credits, e.provider_cost_usd_micros as entry_usd,
                exists (select 1 from public.credit_entries r where r.returns_entry_id = e.id) as returned
           from public.voice_attempts a
           left join public.credit_entries e on e.idempotency_key = a.charge_key and e.kind = 'voice'
          where a.state = 'awaiting_answer' and a.created_at <= now() - make_interval(secs => $1)
          order by a.created_at, a.id
          limit 1
          for update of a skip locked`,
        [o.afterSeconds],
      );
      if (!rows.length) { await c.query('rollback'); done = true; break; }
      const a = rows[0];
      const end: AttemptEnd = a.entry_id === null ? 'not_charged' : a.returned ? 'returned' : 'unconfirmed';
      await c.query(`update public.voice_attempts set state = $2, settled_at = now(), settled_by = 'scheduler' where id = $1`, [a.id, end]);
      if (end === 'unconfirmed') {
        const r: RaisedAttempt = {
          attemptId: Number(a.id), creatorId: a.creator_id, projectId: a.project_id, entryId: Number(a.entry_id),
          microCredits: -Number(a.micro_credits), providerCostUsdMicros: Number(a.entry_usd ?? a.usd),
        };
        await c.query(`insert into public.alerts (kind, detail) values ('voice_unconfirmed', $1::jsonb)`, [JSON.stringify({
          creatorId: r.creatorId, projectId: r.projectId, turnId: a.turn_id, entryId: r.entryId, microCredits: r.microCredits,
          providerCostUsdMicros: r.providerCostUsdMicros, characters: a.characters, attemptId: r.attemptId, raisedBy: 'scheduler',
          afterSeconds: o.afterSeconds,
          why: 'no answer was recorded for this voice request: the process that sent it most likely stopped while it waited',
        })]);
        raised.push(r);
      } else quiet += 1;
      await c.query('commit');
      done = true;
    } finally {
      if (!done) await c.query('rollback').catch(() => {});
      c.release();
    }
  }
  return { raised, quiet };
}
