# lib/credits — one credit balance per creator

Built to the v1.4-proposed rows `REQ-PROD-57` to `64`, `REQ-MON-12` to `14` and `REQ-TECH-77`
(`docs/REQUIREMENTS.md` §3.1.5, §3.2.1, §5.3). Beside the old reservation ledger (`lib/ledger`), which it
neither reads nor writes. Tables: `supabase/migrations/20261204060000_credits.sql`.

## Units

- **Millionths of a credit** (`microCredits`) for every credit amount. Entries are signed: negative takes
  from the balance, positive adds to it. Nothing is rounded to a whole credit (`REQ-PROD-59`).
- **Millionths of a dollar** (`...UsdMicros`) for every money amount.
- Whole numbers only, in `bigint` columns; arithmetic in BigInt. No floating point anywhere.

## Settings (read when needed, from `process.env` or the `env` passed in; only the last two have a default)

| Setting | Meaning | Unit |
|---|---|---|
| `CREDIT_COVERS_USD_MICROS` | Provider cost one credit covers (`REQ-PROD-60`) | millionths of a dollar, ≥ 1 |
| `CREDITS_PER_USD` | Credits a dollar of the plan's price buys (`REQ-MON-12`); recorded on every charge | credits, ≥ 1 |
| `PLAN_MONTHLY_CREDITS` | Monthly grant with a paid plan | whole credits, ≥ 0 |
| `FREE_TIER_CREDITS` | Monthly grant without one | whole credits, ≥ 0 |
| `ROLLOVER_CAP_CREDITS` | Most plan credits a paid creator carries into the next month (a call may pass its plan's own cap instead) | whole credits, ≥ 0 |
| `BOUGHT_CREDITS_MONTHS` | Months after purchase at which what is left of a purchase expires (`REQ-MON-14` as amended); default 12. **Read when a purchase is made and recorded on it** (`expires_after_months`): a later change re-dates nothing already bought | months, ≥ 1 |
| `OPEN_MODEL_CALL_ALERT_MINUTES` | A model call open longer than this is raised to the team (`raiseOpenModelCalls`, the health report); default 90, longer than the gateway's `providerMaxMs` and its close retries | minutes, ≥ 1 |
| `OPEN_MODEL_CALL_SETTLE_MINUTES` | A model call open longer than this whose billing proxy is gone is charged from the usage the proxy recorded (`settleOpenModelCalls`); unset: the value of `OPEN_MODEL_CALL_ALERT_MINUTES` (so it is settled when it would have been raised: one alert, not two). A placeholder | minutes, ≥ 1 |

`FREE_TIER_CREDITS` is the free allowance's amount (`REQ-MON-15`, below); `FREE_ALLOWANCE_ACCOUNTS` (0 when unset) how
many accounts may receive it. Both 0 (or unset): nobody receives anything (decision 83 stands until the owner sets them).

An unset (without a default) or malformed setting throws `CreditsError` (`code: 'config'`) naming it, before anything is
written. Because they are read on each call, a change takes effect without a code change.

## Functions

Every function takes a `Db`: a pool, a client inside the caller's transaction (run under a savepoint),
or a client outside one (given its own transaction).

**Isolation levels.** Every insert of an entry updates the creator's `credit_accounts` row (a counter,
`entry_count`) before the database's cover check, which takes the row lock. At READ COMMITTED (the
Postgres and Supabase default) the check then reads every committed entry. At REPEATABLE READ or
SERIALIZABLE a writer whose snapshot predates another entry of the same creator gets a serialization
failure (40001) instead of making the check on a stale sum (C1 of
`docs/verification/credits-gateway-2026-12-04.md`). **Every transaction lib/credits opens itself (a pool, a
client outside one) is begun `isolation level read committed`, whatever the session's
`default_transaction_isolation`** (F4 of `docs/verification/credits-gateway-2-2026-12-04.md`): the counter
update then waits for the creator's lock and goes on, so a model charge is not lost to serialization
failures however many land at once. A 40001 or deadlock is still retried, up to `SERIALIZATION_TRIES` (8)
tries in all with a short jittered pause; every function is idempotent by key, so a retry is safe. Inside a
caller's transaction the caller's level stands and a 40001 is thrown to the caller, who must retry the
whole transaction. (`atomically` is exported unchanged for lib/projects; its new third argument
`{ isolation: 'read committed' }`, exported as `RC`, is what lib/credits passes.) So at any isolation
level two upfront charges that together exceed the balance never both pass, for lib/credits and for a
direct SQL writer alike; through a pool the loser is refused for lack of cover.

- `balance(db, creator, {env?})` — the sum of the creator's entries, **less what is left of any purchase past its
  expiry instant and not yet expired by an entry** (C3-2 of `docs/verification/credits-gateway-3-2026-12-04.md`).
  Computed when asked: the sweep's `purchase_expiry` entry then changes nothing a creator can observe. When no
  purchase is due (one indexed `exists`), it is the plain sum.
- `canSpend(db, creator, {env?})` — `balance > 0`, the same balance. Checked before a model call is sent
  (`REQ-PROD-62`).
- `charge(db, {creatorId, projectId, kind: 'model'|'screening', providerCostUsdMicros, idempotencyKey})`
  — deducts `ceil(cost × 1,000,000 / CREDIT_COVERS_USD_MICROS)` millionths of a credit. **Never refused
  for lack of balance**: the call has been made; the balance may go below zero (a deficit). The same key
  deducts once and returns the first entry; a key reused for a different charge throws `key_reused`.
- `chargeUpfront(db, {…, kind: 'voice'|'renderer', …})` — the same conversion, but refuses (returns
  `{ok: false, balance, price, shortfall}`, writing nothing) unless the balance covers the price. Atomic:
  inserts for one creator are serialized on a lock row (`credit_accounts`) and the database's insert
  trigger re-checks the cover for every writer, at every isolation level (above), so two upfront charges
  that together exceed the balance cannot both pass. Replaying a key already charged returns that entry.
  Under the creator's lock it first writes the expiry of any purchase past due, so the cover is checked on
  credits that are still valid; and the trigger refuses an upfront charge (`check_violation`, detail
  `purchase_expiry_due`) written around lib/credits while such a purchase is not yet expired.
- `returnCharge(db, {entryId})` — gives a **voice** charge back (after every try of the voice tool
  failed). One return per charge (`returns_entry_id` is unique), mirroring it: same project and rates,
  opposite credits and provider cost.
- `swapVoiceCharge(db, {entryId, providerCostUsdMicros}, {env?})` — lib/voice's reconcile: a voice charge taken
  before the request replaced by the charge for what the provider billed, **in one transaction** under the creator's
  lock (V5-1 of `docs/verification/fix-rounds-2026-12-04.md`): the billed charge as an upfront charge (key
  `voice_billed:<entry>`; refused, `{ok: false, …}` and nothing written, if the balance does not cover it while the
  first charge is still held), then the first charge returned (`voice_return:<entry>`). Both or neither. Asked again
  it writes nothing and returns the same two entries (`duplicate`). Refused (`invalid`) for an entry that is not a
  voice charge, or one already returned without this swap. Tested: `tests/credits-swap.spec.ts`.
- `grantPlanCredits(db, {creatorId, billingMonth: 'YYYY-MM', hasPaidPlan})` — `PLAN_MONTHLY_CREDITS` or
  `FREE_TIER_CREDITS`. One per creator and month (a second call returns the first grant). **Use
  `startBillingMonth`**; this stays exported for tests only. It refuses (`out_of_order`, writing nothing) when
  the month before was granted and not turned, since the turn run afterwards would trim the new grant.
- `purchaseCredits(db, {creatorId, microCredits, hasPaidPlan, verified: true, idempotencyKey}, {env?})` — records
  `BOUGHT_CREDITS_MONTHS` on the purchase;
  refused (`{ok: false, reason: 'no_paid_plan'}`) without a paid plan; throws unless `verified === true`.
  Use the payment's id as the key.
- `refund(db, {creatorId, projectId?, microCredits, givenBy, reason, idempotencyKey})` — the team's
  refund, recording who and why.
- `rollover(db, {creatorId, billingMonth, hasPaidPlan, capCredits?})` — the month's turn (`REQ-MON-14`). The
  **plan credits** the creator holds above the cap (`capCredits`, a plan's own cap, else
  `ROLLOVER_CAP_CREDITS`; 0 without a paid plan) expire, **as the balance stands when the turn runs** (the
  owner's rule, 2026-12-04): nothing is computed as of a past month's end. Bought credits are never counted
  or expired here. A deficit is left as it is. Always writes one `rollover_expiry` entry (zero if nothing
  expires), recording the cap it applied, so it is idempotent per creator and month; a turn run late, twice,
  or for several missed months at once removes the excess once and then finds nothing more. Takes the
  creator's lock first, so a charge committed while it waits is counted. Also expires purchases that are due
  (below), in the same transaction. **Use `startBillingMonth`**; this stays exported for tests only. It refuses
  (`out_of_order`, writing nothing) when a later month was already granted and this month was not yet turned:
  the old order, which trimmed the new month's grant (the third report's RISK).
- `startBillingMonth(db, {creatorId, billingMonth, hasPaidPlan, capCredits?})` — **the one operation the
  payment side calls when a plan payment for `billingMonth` arrives**: atomically, the turn of the month
  before (skipped if that month was turned already), then the month's grant. Idempotent per creator and
  billing month: called again, it writes nothing and returns the grant (`duplicate: true`). After a
  downgrade, pass the lower plan's cap: the excess expires. Without a paid plan every plan credit expires and
  `FREE_TIER_CREDITS` (0) is granted.
- `startBillingMonth`'s input also takes `monthlyCredits` (decision 103): the paid plan's own monthly amount, passed
  by the payment side from its list of plans; without it, `PLAN_MONTHLY_CREDITS`.
- `endPlan(db, {creatorId, keepCredits})` → `{month, turn, duplicate}` — **decisions 102, 112: the creator's plan has
  ended.** The plan credits above `keepCredits` (the ended plan's `PLAN_END_KEEP_CREDITS`: 0, or a number; not the
  rollover cap) expire **once**, as the balance stands now, and **nothing is granted**; what remains stays with no time
  limit. Bought credits are untouched. It is the turn of the creator's latest granted month without the next grant
  (one `rollover_expiry`, key `rollover:<creator>:<month>`, recording `keepCredits` as the cap applied): idempotent
  (told twice, or twice at once: one entry); a later `startBillingMonth` of the next month finds that month turned and
  does not turn it again; a grant that arrives after the end is a later month, so calling `endPlan` again trims it too.
  A creator never granted: `{month: null}`, nothing written. The caller (lib/payments) decides that the plan has ended
  and that no other plan continues. `startBillingMonth` is unchanged by it. Tested: `tests/req-mon-14-plan-end.spec.ts`.
- `expirePurchases(db, {creatorId, now?})` — what is left of each purchase expires at its **expiry instant**:
  `created_at` plus the months recorded on the purchase (`expires_after_months`; for a row without one,
  `BOUGHT_CREDITS_MONTHS`), **on the UTC calendar whatever the session's time zone** (Postgres adds months on
  the session's calendar, so the date is taken in UTC: from a Pacific/Honolulu session a purchase of 1 March
  2027 05:00 UTC expires 1 March 2028 05:00 UTC, not 29 February). One `purchase_expiry` entry per purchase
  (naming it, `expires_entry_id`; zero if nothing is left). Idempotent. `expireDuePurchases(db, {now?})` does it
  for every creator with a purchase due; lib/ops runs it on its scheduler (`expire_due_purchases`, every 5
  minutes). Before it runs, `balance`, `canSpend`, `balanceParts` and the upfront cover check already leave the
  lot out, and nothing is drawn from it, so the entry changes nothing a creator can observe. So does the
  `credit_balances` view a creator's own client reads (below). The expiry instant has **one definition**, the
  migration's SQL function `credits_read.purchase_expires_at(created_at, months)`: the insert trigger, the view and
  this library (`buckets.ts` `purchaseExpiresAtSql`) all call it.
- `balanceParts(db, creator)` — how the balance is made up: `{balanceMicroCredits, planMicroCredits,
  boughtMicroCredits, deficitMicroCredits, purchases}` (balance = plan + bought − deficit). For the team and
  the payment side; the creator sees one number.
- `projectReport(db, project, {creatorId?})`, `creatorReport(db, creator)` — per kind (model, voice,
  renderer, screening): provider cost, credits deducted, what they sold for, and the difference.
  Per entry, value = round(deducted micro-credits / that entry's `credits_per_usd`) in millionths of a
  dollar (halves away from zero); difference = Σ value − Σ provider cost. Voice returns count under voice;
  refunds are reported apart (`refundedMicroCredits`).
- `formatCredits(microCredits, decimals = 0)` — for display only: rounded **down**, so a balance never
  shows as more than it is (12.99 → "12", −0.4 → "−1").

## The free allowance (`REQ-MON-15`) and an upgrade's grant (`REQ-MON-16`)

- `noteEmailConfirmed(db, {creatorId, confirmedAt})` → `{first, allowance}`: the web app calls it when it first sees the
  creator's email confirmed by Supabase Auth (`REQ-PROD-38` as amended: web/server/guard.ts, the sign-in callback). In
  one transaction: `creators.email_confirmed_at` recorded (fixed once set: a trigger), and `grantFreeAllowance`.
- `grantFreeAllowance(db, {creatorId})` → `{given: true, seq, entry, duplicate}` or `{given: false, why: 'off' | 'count_reached'}`:
  `FREE_TIER_CREDITS` whole credits as an entry of kind **`free_allowance`**, to the first `FREE_ALLOWANCE_ACCOUNTS`
  accounts, in the order they were seen confirmed (`free_allowance_grants.seq`, 1, 2, ...). **At most once per account**
  (unique creator in `free_allowance_grants`, and a unique index on the kind per creator in `credit_entries`, whoever
  writes); **the count is never passed**: every grant takes one transaction-level advisory lock (`7015015015`) before it
  counts, so grants happen one at a time (twenty at once with a count of 3: exactly three; `tests/req-mon-15.spec.ts`).
  The caller must only call it for a confirmed account. `freeAllowanceGrants(db)`: who received it, in order (the team's
  page). Tables: `supabase/migrations/20261205130000_free_allowance_and_plan_change.sql`.
- **Spending order and expiry of the free credits: the Orchestrator's proposal, awaiting the owner** (the row: "spent
  after plan credits and before bought ones, and do not expire"): a charge draws plan credits, then free credits, then
  the oldest purchase; the month's turn (`rollover`, `startBillingMonth`) and a plan's end (`endPlan`) take plan credits
  only, so free credits are never trimmed; they never expire. `balanceParts` reports them (`freeMicroCredits`).
- `grantPlanChange(db, {creatorId, monthlyCredits, sourceKey})`: an upgrade's grant (lib/payments, from the paid
  invoice): the new plan's monthly credits as **plan credits**, kind **`plan_change`**, keyed `plan_change:<invoice>`,
  with no billing month and **no trim** of what the creator holds; the next regular month's turn trims them like any plan
  credits.

## Plan credits and bought credits (`buckets.ts`)

The balance is one number, the sum of the entries. Which part of it is plan credits, what is left of each
purchase, and the deficit are **not stored**: `buckets.ts` derives them from the creator's entries in id
order (exact, append-only; checked against the sum every time):

- **Arriving credits fill the deficit first** (`REQ-PROD-62`, `REQ-MON-13`): a grant or a refund, then the
  rest is plan credits; a purchase, then the rest is that purchase's lot; a voice return, then the rest goes
  back to the purchase lots its voice charge drew from (if not past their expiry), then plan credits.
- **A charge draws plan credits first, then the free allowance's credits (`REQ-MON-15`), then the oldest purchase** not
  yet past its expiry time, then becomes a deficit (`DECISIONS-PENDING` 82, 106). A `plan_change` arrives as plan
  credits, a `free_allowance` as free credits; a voice return goes back to its purchase lots, then to the free credits
  its charge drew, then to plan credits. `credits_read.due_unexpired` (the SQL port) was replaced with the same rules.
- **A `rollover_expiry` takes plan credits only.** A **`purchase_expiry`** takes what is left of its lot.
- Refunds are plan credits (the cap counts them; they expire at the turn of a creator without a plan).

Cost: each turn, purchase expiry and `balanceParts` reads all of one creator's entries, and so do `balance`,
`canSpend` and a read of the creator's `credit_balances` row while a purchase of the creator is past its expiry and
not yet expired (at most one sweep interval).

The three sweeps (`charge_pending_model_calls`, `expire_due_purchases`, `raise_open_model_calls`) run in the
scheduler process `tools/ops/run-scheduler.ts` (with lib/ops' own three tasks; `DATABASE_URL` and the settings
above from its environment; two copies at once are safe).

**The `credit_balances` view** (fourth report's RISK: it was a plain sum, showing an expired purchase until the
sweep) is the sum of the creator's entries less `credits_read.due_unexpired(creator, now())`: what is left of
purchases past their expiry instant with no expiry entry yet, by the rules above. That function is a line-by-line
port of `derive()` to PL/pgSQL (SECURITY INVOKER, so the reader's row-level security applies; it returns 0 after one
indexed check when nothing is due). **Change one, change the other**: `tests/req-mon-14.spec.ts` checks the view
equals `balance()` on 40 random histories, before and after the sweep.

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
- `raise({kind: 'gateway_spill_rejected', detail})` — an `alerts` row the gateway raises when a line of its spill
  file fails its keyed checksum (lib/gateway's `spillKey`): the line is not settled, the team looks.
- `abandonCall({callId, reason, measured?})` — the row settled `abandoned` with nothing deducted, the
  measured cost and usage kept on it when given, and an `alerts` row of kind `model_call_abandoned`. A
  call already settled is left as it is.
- `unsettledModelCalls(db, {openedBefore?})` — rows still `open`: calls whose reply was never settled
  (the gateway stopped between the provider's reply and the deduction). `modelCall(db, callId)` reads one.
- `raiseOpenModelCalls(db, {now?})` — run by lib/ops' scheduler (`raise_open_model_calls`, every 5 minutes): one `alerts` row of kind
  `model_call_open` (creator, project, run, model, opened at, age) for every call open longer than
  `OPEN_MODEL_CALL_ALERT_MINUTES`, **exactly once per call** however often or concurrently it runs (a unique
  index on the alert's `operation_key`, `model_call_open:<call id>`). Returns the alerts it wrote. lib/ops'
  `health()` also counts open model calls (`providerCalls.notYetCounted`, `oldestOpen`, and
  `providerCalls.modelCalls`) and flags `model_calls_open_stale`.
- `settleModelCallByHand(db, {callId, costUsdMicros, settledBy, reason, providerRequestId?})` — the team
  settles an **open or abandoned-with-nothing-deducted** call at a cost it states (from the provider's
  console): deducted as the call's own charge (key `model_call:<call id>`) and the row settled
  `charged_by_hand` with who and why, in one transaction. A replay with the same cost returns the record; a
  charged call is refused (`already_settled`), except a `charged_late` one at the same cost (returned as it is).
- **A charge pending** (C3-1 of the third report): a call `abandoned` with a measured cost (`cost_usd_micros`
  not null) and no entry is a cost the provider billed that the database could not take when the reply
  ended. It is durable (that row) and is charged exactly once, idempotent on the call id, by whichever comes
  first: `chargePendingModelCalls(db, {env?, limit?})` (lib/ops runs it every minute,
  `charge_pending_model_calls`; each call in its own transaction under its row lock; returns `{charged,
  failed}`), a late `closeCall` at that cost (the gateway's in-memory retry or its spill-file replay), or
  `settleModelCallByHand` at that cost. It is then `charged_late`: the measured cost deducted, the reason kept.
  `chargePendingCalls(db)` lists them; lib/ops' health counts them (`providerCalls.modelCalls.chargePending`)
  and flags `model_calls_charge_pending` once one has waited twice the sweep's interval. **Abandoned with
  nothing measured** (cost null: a reply cut before its usage) stays a separate state, for the team
  (`settleModelCallByHand`).
- **A call whose billing proxy died mid-reply** (REQ-PROD-58, decision 72; `settle-open-calls` handover). The gateway
  names its instance on the call (`openCall({…, instance})`: the worker's heartbeat instance) and, while a streamed reply
  passes, writes the usage reported so far on the OPEN row (`recordUsage({callId, providerRequestId, usage})`: columns
  `seen_usage`, `seen_at`, `provider_request_id`; the input side at once from `message_start`, the cumulative output count
  from `message_delta`, paced; a figure smaller than the recorded one is ignored). `settleOpenModelCalls(db, {staleSeconds,
  env?, now?, limit?, priceTable?})` charges every call open longer than `OPEN_MODEL_CALL_SETTLE_MINUTES` whose proxy has
  no heartbeat younger than `staleSeconds` that is not marked stopped (none at all counts as gone; judged by the
  database's clock) and which has a seen usage: priced at the price table (lib/agent/prices, the gateway's
  `priceReading`), charged as the call's own charge (key `model_call:<call id>`), the row settled `charged_late` with
  `partial = true` and a reason saying the true figure may be higher, and ONE `model_call_settled_partial` alert (unique
  `operation_key`). Each call in its own transaction under its row lock, the conditions checked again there. Exactly once:
  two sweeps at once settle it once; `settleModelCallByHand` at the same cost returns it, at another cost is refused
  (`already_settled`, saying it was settled automatically); a late `closeCall` or `abandonCall` with a measured figure (the
  proxy was frozen, or its spill file is replayed) charges only **the rest** (`cost - charged`, key
  `model_call_rest:<call id>`, columns `topup_entry_id`, `topup_cost_usd_micros`, alert `model_call_rest_charged`), once;
  a figure not above what was charged changes nothing. A call with **no usage seen** (the proxy died before the
  provider's `message_start` reached it) is not settled: nothing can be known of the provider's figure, so nothing is
  charged and `raiseOpenModelCalls` raises it (`model_call_open`, `usageSeen: false`, a reason saying nothing was charged)
  for a person (`settleModelCallByHand`). A seen usage that cannot be priced is raised the same way. lib/ops runs it
  inside `raise_open_model_calls`, before raising, and only once that task has reached the database for
  `HEARTBEAT_STALE_SECONDS` in a row; `raiseOpenModelCalls(db, {staleSeconds})` then leaves out calls due for it.
- **Kinds.** `openCall({…, kind?})` takes `'model'` (the default) or `'screening'`; the record keeps it and
  the charge is an entry of that kind, so one charger and one table serve the agent's calls and the
  screener's. The gateway passes the kind its run credential was issued with.

Every charger transaction runs at READ COMMITTED (above). A deduction that still fails every retry is
abandoned with the measured cost on the record (a charge pending, above) and an alert
(`model_call_abandoned`); if even that cannot be written (the database unreachable for every try), the call
stays open, the gateway keeps the settlement in memory and in its spill file (lib/gateway), and
`raiseOpenModelCalls` raises the open call if neither ever lands.

A settled row never changes again and no row is ever deleted (triggers, the owner included). The entry a
settled row names must be **that call's own model charge**: same creator and project, kind `model`, key
`model_call:<call id>`, the settled cost (the update trigger refuses anything else, for every role; risk e). No creator
reads `credit_model_calls` (it holds the provider cost); `service_role` may select, insert and update
(the trigger allows one update from `open` to a settled outcome, and from `abandoned` with no entry to
`charged_by_hand`, or to `charged_late` at its measured cost; since 20261205160000_model_call_seen_usage.sql also: an
open row may have only its seen usage and request id written; `open` to `charged_late` only with `partial` and at its
seen usage; and one rest added to a partial settlement, naming its own `model_call_rest:<call id>` entry at that cost).

## Who may read and write (row-level security)

A creator (Supabase `authenticated`) may read, of their own entries only, the columns `id, creator_id,
project_id, kind, micro_credits, billing_month, returns_entry_id, refund_reason, created_at` (column
grants), plus `expires_entry_id` and `expires_after_months` (which purchase an expiry closes, and how long a
purchase lasts: the view needs them), and their row of the `credit_balances` view. Schema `credits_read` holds only
the view's two functions (`purchase_expires_at`, `due_unexpired`); `authenticated` and `service_role` may use and
execute them; `credits_private` stays closed to every API role. Not the provider cost, either rate, who gave a
refund, or the key. Only the server writes: `service_role` may select and insert; no API role may update,
delete or truncate, and triggers refuse update, delete and truncate to every connection, the owner
included (a plain `TRUNCATE credit_entries` is refused by Postgres before the trigger, because
`credit_model_calls` refers to the entries; with `CASCADE` the triggers refuse it).
