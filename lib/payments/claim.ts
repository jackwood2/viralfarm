// The per-creator guard for work that talks to Stripe (payments_creator_claims, migration 20261205070000).
//
// No database connection and no lock is held across a request to Stripe (docs/verification/web-and-fixes-2026-12-05.md,
// B1 new fault 1): the work CLAIMS the creator in one short transaction (a row naming it as the holder until an
// expiry), makes its Stripe requests with no connection held, then RECORDS what Stripe answered in another short
// transaction that first checks the claim is still its own, and gives the claim back. A second piece of work for the
// same creator waits for the claim by asking again now and then (a short transaction each time, nothing held in
// between), up to a bound; a holder that died is replaced once its expiry passes. Opening a payment page also counts
// against a per-creator limit on how often a checkout may be opened (CHECKOUT_LIMIT per CHECKOUT_LIMIT_WINDOW_SECONDS).
//
// Every Stripe request has its own timeout (StripeClient), and the whole of the work's requests a deadline
// (STRIPE_WORK_MS) shorter than the claim's life (CLAIM_HOLD_SECONDS), so a claim never runs out under work still
// talking to Stripe for it.
import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../credits/db';
import { PaymentsError } from './errors';
import { withRole } from './role';
import type { Env } from './config';

/** How long a claim lasts unless given back: longer than STRIPE_WORK_MS plus the two short transactions. */
export const CLAIM_HOLD_SECONDS = 60;
/** The deadline of all the Stripe requests one piece of work makes under a claim. */
export const STRIPE_WORK_MS = 30_000;
/** How long a creator's page request waits for another of their payment requests to finish before it is told to retry. */
export const CHECKOUT_WAIT_MS = 15_000;
/** How long a Stripe notice waits for the creator's claim before it is answered 500 (Stripe delivers it again later). */
export const NOTICE_WAIT_MS = 10_000;

/** Another payment request of this creator is still being made: try again in a moment. */
export class ClaimBusyError extends PaymentsError {
  constructor(message = 'another payment request of this creator is still being made') {
    super(message, 'busy');
    this.name = 'ClaimBusyError';
  }
}

/** The creator opened too many payment pages in the current window. */
export class CheckoutLimitError extends PaymentsError {
  constructor(readonly retryAfterSeconds: number) {
    super(`too many payment pages opened; the next may be opened in ${retryAfterSeconds} s`, 'rate_limited');
    this.name = 'CheckoutLimitError';
  }
}

export interface CheckoutLimit {
  /** Payment pages (plan and packs together) a creator may open per window. */
  limit: number;
  windowSeconds: number;
}

/**
 * CHECKOUT_LIMIT (default 10) payment pages per CHECKOUT_LIMIT_WINDOW_SECONDS (default 600) per creator. Neither is a
 * product value: a bound on how often one creator can make us call Stripe (each page is 4 to 14 requests against a rate
 * limit every creator shares), far above what paying once needs.
 */
export function readCheckoutLimit(env: Env): CheckoutLimit {
  const num = (name: string, dflt: number, max: number) => {
    const v = env[name]?.trim();
    if (!v) return dflt;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new PaymentsError(`${name} must be a whole number from 1 to ${max}`, 'config');
    return n;
  };
  return { limit: num('CHECKOUT_LIMIT', 10, 1000), windowSeconds: num('CHECKOUT_LIMIT_WINDOW_SECONDS', 600, 86_400) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Attempt = { got: true } | { got: false; limitedFor?: number };

/**
 * Takes the creator's claim (waiting up to `waitMs` for another holder, nothing held while waiting) and returns its
 * token. With `count`, opening a page is also counted against the limit: refused at once (CheckoutLimitError) when the
 * window is full. Throws ClaimBusyError when the wait runs out.
 */
export async function claimCreator(db: Db, role: string | undefined, creatorId: string, o: { waitMs: number; count?: CheckoutLimit; holdSeconds?: number }): Promise<string> {
  const token = randomUUID();
  const hold = o.holdSeconds ?? CLAIM_HOLD_SECONDS;
  const end = Date.now() + o.waitMs;
  let pause = 25;
  for (;;) {
    const r: Attempt = await withRole(db, role, async (tx) => {
      await tx.query(`insert into public.payments_creator_claims (creator_id) values ($1) on conflict (creator_id) do nothing`, [creatorId]);
      const { rows } = await tx.query(
        `select holder is not null and held_until > now() as held, opens,
                window_started_at is not null and window_started_at > now() - make_interval(secs => $2::double precision) as in_window,
                ceil(extract(epoch from (window_started_at + make_interval(secs => $2::double precision) - now())))::int as window_left
           from public.payments_creator_claims where creator_id = $1 for update`,
        [creatorId, o.count?.windowSeconds ?? 1],
      );
      const row = rows[0];
      if (o.count && row.in_window && row.opens >= o.count.limit) return { got: false, limitedFor: Math.max(1, row.window_left) };
      if (row.held) return { got: false };
      await tx.query(
        `update public.payments_creator_claims
            set holder = $2::uuid, held_until = now() + make_interval(secs => $3::double precision),
                window_started_at = case when $4::boolean then (case when $5::boolean then window_started_at else now() end) else window_started_at end,
                opens = case when $4::boolean then (case when $5::boolean then opens + 1 else 1 end) else opens end
          where creator_id = $1`,
        [creatorId, token, hold, o.count !== undefined, row.in_window === true],
      );
      return { got: true };
    });
    if (r.got) return token;
    if (r.limitedFor !== undefined) throw new CheckoutLimitError(r.limitedFor);
    if (Date.now() >= end) throw new ClaimBusyError();
    await sleep(pause + Math.floor(Math.random() * pause));
    pause = Math.min(pause * 2, 400);
  }
}

/** Inside the transaction that records the work: refused (ClaimBusyError) unless the claim is still this token's. */
export async function assertClaimHeld(tx: Tx, creatorId: string, token: string): Promise<void> {
  const { rows } = await tx.query(
    `select 1 from public.payments_creator_claims where creator_id = $1 and holder = $2 and held_until > now() for update`,
    [creatorId, token],
  );
  if (!rows.length) throw new ClaimBusyError('the creator\'s claim ran out before the work was recorded; nothing was recorded');
}

/** Gives the claim back (only if it is still this token's). */
export async function releaseClaim(db: Db, role: string | undefined, creatorId: string, token: string): Promise<void> {
  await withRole(db, role, (tx) => tx.query(
    `update public.payments_creator_claims set holder = null, held_until = null where creator_id = $1 and holder = $2`,
    [creatorId, token],
  ));
}
