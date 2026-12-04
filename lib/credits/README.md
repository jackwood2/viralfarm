# lib/credits — one credit balance per creator

Built to the v1.4-proposed rows `REQ-PROD-57` to `64`, `REQ-MON-12` to `14` and `REQ-TECH-77`
(`docs/REQUIREMENTS.md` §3.1.5, §3.2.1, §5.3). Beside the old reservation ledger (`lib/ledger`), which it
neither reads nor writes. Tables: `supabase/migrations/20261204060000_credits.sql`.

## Units

- **Millionths of a credit** (`microCredits`) for every credit amount. Entries are signed: negative takes
  from the balance, positive adds to it. Nothing is rounded to a whole credit (`REQ-PROD-59`).
- **Millionths of a dollar** (`...UsdMicros`) for every money amount.
- Whole numbers only, in `bigint` columns; arithmetic in BigInt. No floating point anywhere.

## Settings (no defaults; read when needed, from `process.env` or the `env` passed in)

| Setting | Meaning | Unit |
|---|---|---|
| `CREDIT_COVERS_USD_MICROS` | Provider cost one credit covers (`REQ-PROD-60`) | millionths of a dollar, ≥ 1 |
| `CREDITS_PER_USD` | Credits a dollar of the plan's price buys (`REQ-MON-12`); recorded on every charge | credits, ≥ 1 |
| `PLAN_MONTHLY_CREDITS` | Monthly grant with a paid plan | whole credits, ≥ 0 |
| `FREE_TIER_CREDITS` | Monthly grant without one | whole credits, ≥ 0 |
| `ROLLOVER_CAP_CREDITS` | Most a paid creator carries into the next month | whole credits, ≥ 0 |

An unset or malformed setting throws `CreditsError` (`code: 'config'`) naming it, before anything is
written. Because they are read on each call, a change takes effect without a code change.

## Functions

Every function takes a `Db`: a pool, a client inside the caller's transaction (run under a savepoint),
or a client outside one (given its own transaction).

**Isolation levels.** Every insert of an entry updates the creator's `credit_accounts` row (a counter,
`entry_count`) before the database's cover check, which takes the row lock. At READ COMMITTED (the
Postgres and Supabase default) the check then reads every committed entry. At REPEATABLE READ or
SERIALIZABLE a writer whose snapshot predates another entry of the same creator gets a serialization
failure (40001) instead of making the check on a stale sum (C1 of
`docs/verification/credits-gateway-2026-12-04.md`). When lib/credits owns the transaction (a pool, a
client outside one) it retries a 40001 or a deadlock, up to `SERIALIZATION_TRIES` (8) tries in all with a
short jittered pause; every function is idempotent by key, so a retry is safe. Inside a caller's
transaction the 40001 is thrown to the caller, who must retry the whole transaction. So at any isolation
level two upfront charges that together exceed the balance never both pass, for lib/credits and for a
direct SQL writer alike; through a pool the loser is refused for lack of cover.

- `balance(db, creator)` — the sum of the creator's entries.
- `canSpend(db, creator)` — `balance > 0`. Checked before a model call is sent (`REQ-PROD-62`).
- `charge(db, {creatorId, projectId, kind: 'model'|'screening', providerCostUsdMicros, idempotencyKey})`
  — deducts `ceil(cost × 1,000,000 / CREDIT_COVERS_USD_MICROS)` millionths of a credit. **Never refused
  for lack of balance**: the call has been made; the balance may go below zero (a deficit). The same key
  deducts once and returns the first entry; a key reused for a different charge throws `key_reused`.
- `chargeUpfront(db, {…, kind: 'voice'|'renderer', …})` — the same conversion, but refuses (returns
  `{ok: false, balance, price, shortfall}`, writing nothing) unless the balance covers the price. Atomic:
  inserts for one creator are serialized on a lock row (`credit_accounts`) and the database's insert
  trigger re-checks the cover for every writer, at every isolation level (above), so two upfront charges
  that together exceed the balance cannot both pass. Replaying a key already charged returns that entry.
- `returnCharge(db, {entryId})` — gives a **voice** charge back (after every try of the voice tool
  failed). One return per charge (`returns_entry_id` is unique), mirroring it: same project and rates,
  opposite credits and provider cost.
- `grantPlanCredits(db, {creatorId, billingMonth: 'YYYY-MM', hasPaidPlan})` — `PLAN_MONTHLY_CREDITS` or
  `FREE_TIER_CREDITS`. One per creator and month (a second call returns the first grant).
- `purchaseCredits(db, {creatorId, microCredits, hasPaidPlan, verified: true, idempotencyKey})` —
  refused (`{ok: false, reason: 'no_paid_plan'}`) without a paid plan; throws unless `verified === true`.
  Use the payment's id as the key.
- `refund(db, {creatorId, projectId?, microCredits, givenBy, reason, idempotencyKey})` — the team's
  refund, recording who and why.
- `rollover(db, {creatorId, billingMonth, hasPaidPlan})` — call at the end of the billing month. Paid:
  the balance above `ROLLOVER_CAP_CREDITS` expires. Not paid: all of a positive balance expires. A
  negative balance is left as it is. Always writes one `rollover_expiry` entry (zero if nothing expires),
  so it is idempotent per creator and month. Takes the creator's lock first, so a charge committed while
  it waits is counted. **Safe to run late:** the balance the cap applies to is the balance at the month's
  end, taken as the sum of the creator's entries written before the first grant of any later month (by
  entry id); with no later grant yet, the balance now. So a turn run after the next month's grant expires
  what an on-time turn would have and never expires a later grant. Credits spent in the new month before
  a late turn are not counted against the cap; if they were the credits that expire, the turn leaves a
  deficit, which the next credits fill. (`out_of_order` is no longer thrown.)
- `projectReport(db, project, {creatorId?})`, `creatorReport(db, creator)` — per kind (model, voice,
  renderer, screening): provider cost, credits deducted, what they sold for, and the difference.
  Per entry, value = round(deducted micro-credits / that entry's `credits_per_usd`) in millionths of a
  dollar (halves away from zero); difference = Σ value − Σ provider cost. Voice returns count under voice;
  refunds are reported apart (`refundedMicroCredits`).
- `formatCredits(microCredits, decimals = 0)` — for display only: rounded **down**, so a balance never
  shows as more than it is (12.99 → "12", −0.4 → "−1").

Credits added (grant, purchase, refund, voice return) fill a deficit first only because the balance is
a sum: nothing more is needed.

## The gateway's Charger (`charger.ts`)

`new CreditsCharger(pool, {env?})` implements `lib/gateway`'s `Charger` on the balance:

- `canSpend(creatorId)` — `balance > 0` (`REQ-PROD-62`).
- `openCall({callId, creatorId, projectId, runId, model})` — writes a row of `credit_model_calls`
  (creator, project, run, model, `opened_at`, outcome `open`), **before the gateway forwards the
  request**. Ids must be UUIDs; the creator must exist.
- `closeCall({callId, costUsdMicros, usage, providerRequestId, confirmed, unpricedReason?})` — in one
  transaction: a `model` charge of the cost (key `model_call:<callId>`; none when the cost is 0), and the
  row settled `charged` (exact) or `charged_floor` (a floor: also an `alerts` row of kind
  `model_call_floor` with the reason). The same settlement again does nothing; another one for a settled
  call throws `already_settled`.
- `abandonCall({callId, reason, measured?})` — the row settled `abandoned` with nothing deducted, the
  measured cost and usage kept on it when given, and an `alerts` row of kind `model_call_abandoned`. A
  call already settled is left as it is.
- `unsettledModelCalls(db, {openedBefore?})` — rows still `open`: calls whose reply was never settled
  (the gateway stopped between the provider's reply and the deduction). For the team to find and settle
  (`closeCall` or `abandonCall` through the same adapter). `modelCall(db, callId)` reads one.

A settled row never changes again and no row is ever deleted (triggers, the owner included). No creator
reads `credit_model_calls` (it holds the provider cost); `service_role` may select, insert and update
(the trigger allows one update, from `open` to a settled outcome).

## Who may read and write (row-level security)

A creator (Supabase `authenticated`) may read, of their own entries only, the columns `id, creator_id,
project_id, kind, micro_credits, billing_month, returns_entry_id, refund_reason, created_at` (column
grants), and their row of the `credit_balances` view. Not the provider cost, either rate, who gave a
refund, or the key. Only the server writes: `service_role` may select and insert; no API role may update,
delete or truncate, and triggers refuse update, delete and truncate to every connection, the owner
included (a plain `TRUNCATE credit_entries` is refused by Postgres before the trigger, because
`credit_model_calls` refers to the entries; with `CASCADE` the triggers refuse it).
