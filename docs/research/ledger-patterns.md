# Ledger patterns: credits, caps, reservations on Postgres

Research for BUILD-PLAN task 4. Serves `REQ-PROD-42`–`45`, `REQ-PROD-51`–`53`, `REQ-MON-11`,
`REQ-TECH-08`. Every source was fetched on **2026-12-04**. The PostgreSQL pages fetched were the
"current" manual, which on that date was **PostgreSQL 19**. Quotes are short and exact as returned
by the fetching tool; a few were extracted by that tool from long pages, so re-read the page
before a quote decides something contested.

Marked **[own reasoning]** = not a sourced fact; it is this note's reasoning and can be argued with.

This is design research, not evidence for a requirement. If a requirement row comes to rest on one
of these facts, the Source curator copies it into `docs/evidence/`.

## 1. Append-only ledgers and double entry

- Double entry records both sides of every movement. Modern Treasury, "Accounting For Developers,
  Part I" (Lucas Rocha, updated 2025-08-13),
  https://www.moderntreasury.com/journal/accounting-for-developers-part-i :
  "every transaction should record both where the money came from and what the money was used
  for." And on why it catches errors: "Not matching would mean the system created or lost money
  out of nothing."
- Entries are not edited once final. Modern Treasury, "Enforcing Immutability in your
  Double-Entry Ledger" (Jason Jong, 2021-12-14),
  https://www.moderntreasury.com/journal/enforcing-immutability-in-your-double-entry-ledger :
  "if the data has been mutated, then the data is irreversibly destroyed". Corrections are new
  entries: "Completely reverse the ledger transaction by creating a new ledger transaction with
  the opposite amount."
- Pending holds may change; posted entries may not. Same article: "A ledger transaction is
  mutable while pending and immutable once posted."

What this means for us **[own reasoning]**: a full double-entry book (accounts, debits, credits)
is more than Day-1 needs. We take the two ideas that matter: (a) spend entries are only ever
inserted, never updated or deleted, so the history explains every number; (b) a refund (refused
job, `REQ-PROD-52`; failed job, `REQ-PROD-50`) is a new negative entry pointing at the entry it
reverses. Reservations are the "pending" kind and may change state; spend entries are the
"posted" kind and may not.

## 2. Idempotency keys and "charged once"

- Stripe's API reference, "Idempotent requests", https://docs.stripe.com/api/idempotent_requests :
  "use an idempotency key. Then, if a connection error occurs, you can safely repeat the request
  without risk of creating a second object or performing the update twice." Keys: "we suggest
  using V4 UUIDs, or another random string with enough entropy to avoid collisions." A reused key
  with different input is refused: "The idempotency layer compares incoming parameters to those
  of the original request and errors if they're not the same to prevent accidental misuse."
  Keys can be pruned "after they're at least 24 hours old".
- Stripe engineering blog, "Designing robust and predictable APIs with idempotency" (Brandur
  Leach, 2017-02-22), https://stripe.com/blog/idempotency : the failure case is "The call could
  succeed, but the connection break before the server can tell its client about it." The server
  "correlates it with the state of the request on its end" and on a repeat "simply replies with a
  cached result of the successful operation."
- The database enforces uniqueness. PostgreSQL 19 manual, "Constraints",
  https://www.postgresql.org/docs/current/ddl-constraints.html : "Unique constraints ensure that
  the data contained in a column, or a group of columns, is unique among all the rows in the
  table." Nulls: "By default, two null values are not considered equal in this comparison" (can be
  changed with `NULLS NOT DISTINCT`).

What this means for us **[own reasoning]**: our key is not random; it is the stage's own identity,
`(job_id, stage)`, which `REQ-PROD-51` says "has its own ID in the ledger and is charged against
the cap once". A unique index on the settle entries over `(job_id, stage)` makes a second charge
impossible, whatever the code does. A rerun's second settle hits the constraint (`23505`), and the
code books it as ViralFarm's own cost instead. Stripe's 24-hour pruning does not apply: our keys
are kept for ever, because they are the ledger.

## 3. Reserve, then settle (authorise, then capture)

Stripe, "Place a hold on a payment method",
https://docs.stripe.com/payments/place-a-hold-on-a-payment-method :

- "Authorizing a payment guarantees the amount by holding it on the customer's payment method."
- Capture less than held: "To capture less or (for certain online card payments) more than the
  initial amount, pass the amount_to_capture option. A partial capture automatically releases the
  remaining amount."
- Holds expire: "If the authorization expires before you capture the funds, the funds are released
  and the payment status changes to canceled." For online cards, "The amount is typically on hold
  for 7 days".
- Cancel releases: "If you need to cancel an authorization, you can cancel the PaymentIntent."

This is exactly `REQ-PROD-44`: reserve the worst case, record the actual, release the rest;
release everything on failure. Two parts of it carry over **[own reasoning]**: a hold always has
an expiry (section 5), and capture is normally at most the hold.

## 4. Making "check remaining budget and reserve" atomic

`REQ-PROD-45`: two operations on one cap at the same moment cannot both pass a check that only
one fits. Under the default isolation, a plain "read the sum, then insert" is not safe
**[own reasoning]**: both transactions read the same sum before either inserts. Four known ways
to close the gap:

### 4a. Lock a row with `SELECT ... FOR UPDATE`

PostgreSQL 19, "Explicit Locking",
https://www.postgresql.org/docs/current/explicit-locking.html : "FOR UPDATE causes the rows
retrieved by the SELECT statement to be locked as though for update. This prevents them from
being locked, modified or deleted by other transactions until the current transaction ends." Also:
"Row-level locks do not affect data querying; they block only writers and lockers to the same
row."

Trade-off: simple and exact. Operations on one cap queue behind each other; other caps are not
affected. Deadlocks are possible if two transactions lock rows in different orders. The manual:
"The best defense against deadlocks is generally to avoid them by being certain that all
applications using a database acquire locks on multiple objects in a consistent order."

### 4b. A conditional `UPDATE` on a counter row

PostgreSQL 19, "Transaction Isolation",
https://www.postgresql.org/docs/current/transaction-iso.html : "Read Committed is the default
isolation level in PostgreSQL." When an `UPDATE` meets a row a concurrent transaction changed, it
waits, then: "The search condition of the command (the WHERE clause) is re-evaluated to see if the
updated version of the row still matches the search condition."

So `UPDATE cap_periods SET reserved = reserved + $x WHERE id = $id AND settled + reserved + $x <=
cap RETURNING ...` is safe under the default isolation: the second transaction re-checks the
`WHERE` against the first one's result, and gets zero rows if the money is gone
**[own reasoning, from the quoted rule]**. It is one statement, needs no retry loop, and takes
the row lock for us.

### 4c. A `CHECK` constraint as a backstop

PostgreSQL 19, "Constraints": "PostgreSQL does not support CHECK constraints that reference table
data other than the new or updated row being checked." And: "If possible, use UNIQUE, EXCLUDE, or
FOREIGN KEY constraints to express cross-row and cross-table restrictions."

So a `CHECK` cannot say "the sum of all reservations is at most the cap". It **can** say it about
one counter row: `CHECK (settled + reserved <= cap)`, because that references only the row being
written **[own reasoning]**. With 4b this means even a buggy code path cannot push a cap over.

### 4d. Serializable isolation

Same page: Serializable "emulates serial transaction execution for all committed transactions".
The cost: "applications using this level must be prepared to retry transactions due to
serialization failures", which "always return with an SQLSTATE value of '40001'". The manual
also warns that "A sequential scan will always necessitate a relation-level predicate lock. This
can result in an increased rate of serialization failures."

Trade-off: correct without thinking about locks, but every caller needs a retry loop, and
supavisor/PgBouncer transaction pooling, connection counts and scans all affect the failure
rate. More moving parts for the same guarantee as 4a/4b **[own reasoning]**.

### 4e. Advisory locks

PostgreSQL 19, "Explicit Locking": "These are called advisory locks, because the system does not
enforce their use — it is up to the application to use them correctly." Transaction-level ones
"are automatically released at the end of the transaction". Session-level ones are dangerous with
rollback: "a lock acquired during a transaction that is later rolled back will still be held
following the rollback". Functions, "System Administration Functions",
https://www.postgresql.org/docs/current/functions-admin.html : `pg_advisory_xact_lock` "Obtains
an exclusive transaction-level advisory lock, waiting if necessary." Keys are "a single 64-bit key
value or two 32-bit key values".

Trade-off: useful when there is no natural row to lock. We have one (the cap row), so a row lock
is clearer and cannot be forgotten by one code path **[own reasoning]**. If ever used, only the
`_xact_` kind, because a connection pooler may hand a session-level lock's connection to someone
else **[own reasoning]**.

## 5. Reservations that expire when a worker dies

- Martin Kleppmann, "How to do distributed locking" (2016-02-08),
  https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html : a lock needs a
  timeout, "otherwise a crashed client could end up holding a lock forever and never releasing
  it." But a paused client can outlive its lease, so "you need to include a fencing token with
  every write request to the storage service", and the store rejects writes with an older token.
- Stripe holds also expire (section 3): "the funds are released".
- Postgres can end stuck sessions: the isolation page names "idle_in_transaction_session_timeout"
  to "automatically disconnect lingering sessions".

What this means for us **[own reasoning]**: each reservation has `expires_at`. The worker extends
it with its heartbeat (see `job-queue-patterns.md`). A sweeper releases expired ones. Each
reservation carries the job attempt's fencing number; a settle with a stale number, or on a
reservation already released, is not charged to the cap (it is booked as ViralFarm's cost and
alerted). This keeps "recorded spend never exceeds the cap" true even when a slow worker wakes up
late.

## 6. Month boundaries in UTC (`REQ-PROD-42`)

PostgreSQL 19, "Date/Time Functions",
https://www.postgresql.org/docs/current/functions-datetime.html : `date_trunc` with a time zone
argument does "Truncate to specified precision in the specified time zone". For `timestamptz`
input, "truncation to day produces a value that is midnight in that zone. By default, truncation
is done with respect to the current TimeZone setting". And `now()` is the "Current date and time
(start of current transaction)". `AT TIME ZONE` on a `timestamptz` "Converts given time stamp
with time zone to time stamp without time zone, as the time would appear in that zone."

What this means for us **[own reasoning]**: never rely on the session's `TimeZone`. To get the
first day of the UTC month as a `date`, write `date_trunc('month', now() at time zone 'UTC')::date`.
Do **not** write `date_trunc('month', now(), 'UTC')::date`: the truncation is right, but casting
that `timestamptz` to `date` happens in the session's time zone, so a session set to, say,
`America/New_York` would get the last day of the previous month. (Checked 2026-12-04 on the
project's local `postgres:17-alpine`: with `timezone='America/New_York'` and the instant
2026-12-01 02:00 UTC, the first form gave `2026-11-30`, the second `2026-12-01`.) Because `now()` is fixed for the
whole transaction, the check and the reserve in one transaction always agree on the month, even
at 23:59:59.9. A test should run the reserve with the session's `TimeZone` set to something other
than UTC.

## Recommended design for our requirements

Everything in this section is **[own reasoning]** built on the sources above. Product choices
marked **(pending)** belong in `docs/DECISIONS-PENDING.md`.

### Tables

```sql
-- One row per cap. kind: 'manual' (REQ-PROD-02/14) or 'autopilot' (REQ-PROD-34).
create table budget_caps (
  id            bigint generated always as identity primary key,
  creator_id    uuid   not null references creators(id),
  channel_id    uuid   not null references channels(id),
  kind          text   not null check (kind in ('manual','autopilot')),
  cap_credits   bigint not null check (cap_credits >= 0),
  unique (channel_id, kind)
);

-- The counter row per cap per UTC month (REQ-PROD-42). Created on first use.
-- A projection of the ledger, updated in the same transaction as every ledger write.
create table cap_periods (
  cap_id           bigint not null references budget_caps(id),
  period_start     date   not null,              -- first day of the UTC month
  cap_credits      bigint not null,              -- copied from budget_caps, kept in step on edit
  settled_credits  bigint not null default 0 check (settled_credits  >= 0),
  reserved_credits bigint not null default 0 check (reserved_credits >= 0),
  primary key (cap_id, period_start),
  check (settled_credits + reserved_credits <= cap_credits)      -- 4c backstop
);

-- Holds. "Mutable while pending" (section 1). state moves open -> settled | released | expired.
create table reservations (
  id             bigint generated always as identity primary key,
  cap_id         bigint not null,
  period_start   date   not null,
  job_id         uuid   not null,
  stage          text   not null,
  attempt_fence  bigint not null,                -- the job attempt's fencing number (section 5)
  amount_credits bigint not null check (amount_credits > 0),
  state          text   not null default 'open'
                 check (state in ('open','settled','released','expired')),
  expires_at     timestamptz not null,
  created_at     timestamptz not null default now(),
  foreign key (cap_id, period_start) references cap_periods(cap_id, period_start)
);
create index on reservations (expires_at) where state = 'open';

-- Spend. Append-only (section 1). kind 'charge' is a stage's actual cost;
-- 'reversal' is a negative entry undoing one charge (REQ-PROD-50, 52).
create table spend_entries (
  id             bigint generated always as identity primary key,
  cap_id         bigint not null,
  period_start   date   not null,
  job_id         uuid   not null,
  stage          text   not null,
  kind           text   not null check (kind in ('charge','reversal')),
  amount_credits bigint not null,
  reverses_id    bigint references spend_entries(id),
  reservation_id bigint references reservations(id),
  created_at     timestamptz not null default now(),
  check ((kind = 'charge'   and amount_credits >= 0 and reverses_id is null) or
         (kind = 'reversal' and amount_credits <= 0 and reverses_id is not null))
);
-- REQ-PROD-51: a stage is charged once. The idempotency key is the stage itself (section 2).
create unique index spend_once_per_stage on spend_entries (job_id, stage) where kind = 'charge';
-- A charge is reversed at most once.
create unique index reverse_once on spend_entries (reverses_id) where kind = 'reversal';
-- Append-only: the app role may insert and select only.
revoke update, delete on spend_entries from app_role;   -- plus a trigger that raises on UPDATE/DELETE

-- ViralFarm's own costs: screening (REQ-PROD-53), reruns (REQ-PROD-51), late settles.
-- Never read by any cap check.
create table house_costs (
  id bigint generated always as identity primary key,
  job_id uuid, stage text, reason text not null, amount_credits bigint not null,
  created_at timestamptz not null default now()
);
```

Credits are `bigint` whole credits (`REQ-PROD-43`: costs round up, so no fractions reach the
database). The cap is per `(channel, kind)`, matching `REQ-PROD-45` "atomic per cap".

### Reserve (one short transaction)

```sql
begin;
-- make sure this month's counter row exists
insert into cap_periods (cap_id, period_start, cap_credits)
select id, date_trunc('month', now() at time zone 'UTC')::date, cap_credits from budget_caps where id = $cap
on conflict do nothing;

-- 4b: the check and the reserve are one statement
update cap_periods
   set reserved_credits = reserved_credits + $amount
 where cap_id = $cap
   and period_start = date_trunc('month', now() at time zone 'UTC')::date
   and settled_credits + reserved_credits + $amount <= cap_credits
returning period_start;
-- zero rows  -> rollback; the operation is blocked and never runs (REQ-PROD-44)

insert into reservations (cap_id, period_start, job_id, stage, attempt_fence, amount_credits, expires_at)
values ($cap, $period, $job, $stage, $fence, $amount, now() + interval '10 minutes')
returning id;
commit;
```

Why: one statement holds the row lock and re-checks the condition on the latest row (4b), and
the `CHECK` stops any other path (4c). No retry loop, unlike Serializable (4d). The month comes
from `now()`, so it cannot change mid-transaction (section 6).

### Settle (one short transaction)

```sql
begin;
select * from reservations where id = $res for update;          -- 4a
-- if state <> 'open' or attempt_fence <> $fence: late or stale settle.
--   insert into house_costs (..., reason = 'late_settle'); commit; alert.   (section 5)
-- actual = least($actual, amount_credits); any excess goes to house_costs   (pending, below)
insert into spend_entries (cap_id, period_start, job_id, stage, kind, amount_credits, reservation_id)
values ($cap, $period, $job, $stage, 'charge', $actual, $res);
-- unique violation on spend_once_per_stage (23505): the stage was already charged by an earlier
--   attempt. Roll back to a savepoint, book $actual in house_costs instead (REQ-PROD-51).
update cap_periods
   set reserved_credits = reserved_credits - amount,   -- the whole hold leaves
       settled_credits  = settled_credits  + $charged  -- what was charged stays
 where cap_id = $cap and period_start = $period;
update reservations set state = 'settled' where id = $res;
commit;
```

The settle goes to the period the reservation was taken in, not the month of settling
**(pending)**. A reserve at 23:59 on the 31st and a settle at 00:01 on the 1st then stays inside
the check that let it run.

### Release (failure of one attempt, refusal before spend, or expiry)

```sql
begin;
update reservations set state = $new_state           -- 'released' or 'expired'
 where id = $res and state = 'open'
returning cap_id, period_start, amount_credits;
-- zero rows: already settled or released; do nothing
update cap_periods set reserved_credits = reserved_credits - $amount
 where cap_id = $cap and period_start = $period;
commit;
```

A sweeper runs the same release for every `state = 'open' and expires_at < now()`, for example
every minute from Supabase Cron (see `job-queue-patterns.md`). The worker's heartbeat pushes
`expires_at` forward while it is alive.

### Refused or failed job (`REQ-PROD-50`, `52`)

In one transaction: release every open reservation of the job; for every `charge` of the job
without a reversal, insert a `reversal` of the same amount (negative) and subtract it from
`settled_credits` of that charge's period. The `reverse_once` index makes a repeated refund
harmless. History stays complete: the charge and its reversal are both visible.

### Screening (`REQ-PROD-53`)

Screening writes only to `house_costs`. It never touches `cap_periods`, so it cannot block or
be blocked by a cap.

### Plan allowance (`REQ-MON-11`)

"The sum of all a creator's caps can never exceed the current allowance" is a cross-row rule, so
no `CHECK` can hold it (4c). Creating or editing a cap runs in one transaction that first locks
the creator's row (`select ... from creators where id = $c for update`, 4a), sums the creator's
caps, rejects if over, then writes the cap and updates `cap_periods.cap_credits` for the current
month. Locking the creator row first, then cap rows, keeps one lock order everywhere (deadlock
advice, 4a).

### Tests the Implementer should write

- Two concurrent reserves on one cap where only one fits: exactly one succeeds (`REQ-PROD-45`).
  Use two real connections and a barrier, not one connection.
- Settle twice for one stage: one charge row; the second goes to `house_costs` (`REQ-PROD-51`).
- `UPDATE`/`DELETE` on `spend_entries` fails.
- Reserve at a fixed `now()` of 23:59:59 UTC on the last day, then on the 1st: different
  `period_start`; the new month starts at the full cap (`REQ-PROD-42`).
- Expired reservation is released by the sweeper; a later settle with its fence is not charged.
- `settled + reserved` never exceeds the cap after any sequence (property test over random
  operations against a model).
- The counters equal the ledger: `settled_credits` = sum of `spend_entries` per period;
  `reserved_credits` = sum of open reservations.

### Choices left open (for `DECISIONS-PENDING.md`)

- Actual cost above the reservation (the worst-case estimate was wrong): proposed, charge at most
  the reservation, book the rest as house cost, alert. Keeps `REQ-PROD-44` "never exceeds".
- Late settle after expiry: proposed, house cost, alert.
- A reservation's month vs the settle's month: proposed, the reservation's month.
- Reservation lifetime: proposed, 10 minutes, extended by heartbeat. Needs measuring against the
  longest single paid call.
