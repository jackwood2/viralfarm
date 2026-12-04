# Job queue patterns: stages, resume, attempts, per-owner limits on Postgres

Research for BUILD-PLAN task 4. Serves `REQ-PROD-49`, `REQ-PROD-50`, `REQ-PROD-56` (and touches
`REQ-PROD-51` through the ledger, see `ledger-patterns.md`). Every source was fetched on
**2026-12-04**. The PostgreSQL manual fetched was the "current" one, **PostgreSQL 19** on that
date. Quotes are short and exact as returned by the fetching tool.

Marked **[own reasoning]** = not a sourced fact.

## 1. Claiming work with `FOR UPDATE SKIP LOCKED`

PostgreSQL 19, `SELECT`, "The Locking Clause",
https://www.postgresql.org/docs/current/sql-select.html :

> "With SKIP LOCKED, any selected rows that cannot be immediately locked are skipped. Skipping
> locked rows provides an inconsistent view of the data, so this is not suitable for general
> purpose work, but can be used to avoid lock contention with multiple consumers accessing a
> queue-like table."

And: when a locking clause is at the top level, "the rows that are locked are exactly those that
are returned by the query". So `... ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED` hands each
worker a different row without waiting.

A caution from the same manual on advisory locks with `LIMIT` ("Explicit Locking",
https://www.postgresql.org/docs/current/explicit-locking.html): "the LIMIT is not guaranteed to be
applied before the locking function is executed." Lock functions in a `WHERE` with `LIMIT` must be
wrapped in a subquery.

## 2. Do not hold a transaction open while working

brandur, "Postgres Job Queues & Failure By MVCC" (2015-05-18), https://brandur.org/postgres-queues :
"As the age of the oldest transaction increases, the number of dead tuples in the jobs table grows
continually", because "rows that are deleted from a Postgres database are not actually deleted
immediately, but rather only flagged as deleted." The advice is to "monitor long-lived
transactions".

What this means for us **[own reasoning]**: a stage can run for minutes (render). The claim must
be a short transaction that marks the job as taken and commits. The work happens outside any
transaction. Liveness is then shown by a **lease** (a time the claim is good until), not by an open
transaction or a held row lock.

## 3. Leases, heartbeats, and what happens when a worker dies

How existing libraries handle a worker that vanishes:

- **Graphile Worker**, "Error handling", https://worker.graphile.org/docs/error-handling : "Every
  8-10 minutes a worker will sweep for jobs that have been locked for more than 4 hours." Those
  jobs become available again. Its front page, https://worker.graphile.org/docs : "uses SKIP
  LOCKED to find jobs to execute", "Customizable retry count (default: 25 attempts over ~3 days)",
  and "each job will execute at least once".
- **pg-boss**, https://pgboss.io/api/jobs : `expireInSeconds` "Default: 15 minutes. How many
  seconds a job may be in active state before being retried or failed." `heartbeatSeconds`
  "Default: none (disabled). Expected heartbeat interval in seconds." `retryLimit` "Default: 2.
  Number of retries to complete a job." README, https://github.com/timgit/pg-boss : "pg-boss
  relies on Postgres's SKIP LOCKED, a feature built specifically for message queues"; requires
  "Node 22.12 or higher, or Bun" and "PostgreSQL 13 or higher".
- **Oban** (Elixir), "Oban.Lifeline", https://oban.hexdocs.pm/Oban.Lifeline.html : orphaned jobs
  are those "stuck in the executing state because the node was shut down before the job could
  finish"; the rescue window is "1 hour by default". And: "If an executing job has exhausted all
  attempts, the Lifeline plugin will mark it discarded rather than available." The page warns that
  rescue by time alone can move jobs that are still running, so a job can run twice.
- **pgmq** (behind Supabase Queues), https://github.com/pgmq/pgmq : "The visibility timeout is
  the amount of time a message is invisible to other consumers after it has been read by a
  consumer." And: "If the message is NOT deleted or archived within the visibility timeout, it
  will become visible again".
- **Martin Kleppmann**, https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
  : a timeout is needed or "a crashed client could end up holding a lock forever", but a client
  can be paused past its lease, so "you need to include a fencing token with every write request".

What these agree on **[own reasoning]**: a lease that expires; a heartbeat to extend it for long
work; a sweep that makes expired work claimable again; and therefore **at-least-once** execution.
A stage can run twice (a slow worker wakes after its lease was taken over). Handlers must be
idempotent, and every write a stage makes must carry the attempt's fencing number so a stale
worker's late write is refused.

## 4. Attempt counting and a hard maximum

- Graphile Worker defaults to 25 attempts; pg-boss to 2 retries (both above). Oban discards a
  rescued job that "has exhausted all attempts".
- Exponential backoff with jitter is the usual retry delay. Stripe blog (Brandur Leach,
  2017-02-22), https://stripe.com/blog/idempotency : "It's usually recommended that clients follow
  something akin to an exponential backoff algorithm" and "We can address thundering herd by
  adding some amount of random 'jitter' to each client's wait time."

What this means for us **[own reasoning]**: `REQ-PROD-50` says each **stage** gets at most 3
attempts, so the counter lives on the stage, not the job. Count an attempt **when it starts**
(at claim), not when it fails: a worker that is killed never reports failure, and counting at the
start is what makes a crash loop stop after 3 (this is also how Oban's rescue can discard).

## 5. What "resume from the last saved stage" needs stored

`REQ-PROD-49`: stages screen → timeline → [approval, manual only] → scene code → voice → render →
check; each saves its result; a new worker resumes from the last saved one.

**[own reasoning]**, no library does this for us:

- One row per `(job, stage)` with its status, attempt count, and a pointer to its saved output
  (a Supabase Storage path or a small JSON value). A stage is "done" only when its output is
  written **and** the row says `done`, in that order, so a crash between the two reruns the stage
  rather than trusting a missing file.
- Stage outputs written to a path keyed by `(job, stage, attempt)`, then the row records which
  attempt's output is the real one. A stale worker's late upload lands in its own path and is
  ignored.
- The job's current stage is derived: the first stage in order that is not `done`.
- Approval (`REQ-PROD-49`'s manual flow) is a state where the job is **not** claimable
  (`waiting_approval`), so it uses no worker and no concurrency slot while it waits
  (`REQ-PROD-56`).
- What the container needs to restart a stage (the engine version, the guide version, the
  script, scene code files) must be in those saved outputs, not on the dead worker's disk.

## 6. A per-owner concurrency limit where extra jobs wait

None of the sources above documents exactly "at most N running per owner, the rest wait" for
Postgres. Graphile Worker has "Adding jobs to same named queue runs them in series" (N = 1 only).
pg-boss mentions "Queue storage policies to support a variety of rate limiting, debouncing, and
concurrency use cases" without detail on the fetched page. Not found: a documented per-key limit
of N > 1 in these libraries.

The safe pattern **[own reasoning]**: counting running jobs with a plain `SELECT count(*)` inside
the claim is a race under Read Committed (two workers both count N−1 and both start). Serialise
the decision per owner by locking the owner's row in the claim transaction
(`SELECT ... FROM creators WHERE id = $owner FOR UPDATE SKIP LOCKED`, the row lock from
section 1). If another worker holds that owner's row, skip that owner this round. With the row
locked, count the owner's running jobs and claim only if below the limit. Extra jobs stay
`queued`, which is "wait in the queue rather than being rejected".

## 7. Does Supabase offer something ready?

- **Supabase Queues**, https://supabase.com/docs/guides/queues : "a Postgres-native durable
  Message Queue system with guaranteed delivery", "built on the pgmq database extension", and "A
  Message is delivered exactly once to a consumer within a customizable visibility window." The
  fetched page did not state a beta or GA status (not found).
- **Supabase Cron**, https://supabase.com/docs/guides/cron : "Supabase Cron uses the pg_cron
  Postgres database extension"; jobs run "anywhere from every second to once a year"; a job can
  run "SQL snippets or database functions" or make an HTTP request, "such as invoking a Supabase
  Edge Function".

Fit **[own reasoning]**: pgmq gives a visibility timeout (our lease) and delivery, but not stages,
per-stage attempts, approval waits or a per-owner limit; we would keep a jobs table beside it
anyway. A plain jobs table with `SKIP LOCKED` is less code than both together. Supabase Cron fits
the sweeper (expired leases, expired reservations) well. pg-boss is a reasonable library but its
per-owner limit is not documented on the pages read, and it needs Node 22.12+; not recommended
for tonight.

## Recommended design for our requirements

All **[own reasoning]** on the sources above. Items marked **(pending)** go to
`docs/DECISIONS-PENDING.md`.

### Tables

```sql
create table jobs (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null references creators(id),        -- REQ-PROD-56 is per creator
  project_id       uuid not null,
  flow             text not null check (flow in ('manual','autopilot','revision')),
  status           text not null default 'queued'
                   check (status in ('queued','running','waiting_approval',
                                     'succeeded','failed','refused')),
  run_after        timestamptz not null default now(),           -- backoff between attempts
  fence            bigint not null default 0,                    -- bumped at every claim
  lease_owner      text,
  lease_expires_at timestamptz,
  failure_reason   text,                                         -- shown to the creator (REQ-PROD-50, 52)
  created_at       timestamptz not null default now()
);
create index jobs_claimable on jobs (run_after, created_at) where status = 'queued';
create index jobs_running_by_owner on jobs (owner_id) where status = 'running';

create table job_stages (
  job_id      uuid not null references jobs(id),
  stage       text not null check (stage in
               ('screen','timeline','approval','scene_code','voice','render','check')),
  position    smallint not null,                 -- order within the job
  status      text not null default 'pending'
              check (status in ('pending','running','done','failed','skipped')),
  attempts    smallint not null default 0 check (attempts between 0 and 3),   -- REQ-PROD-50
  output_ref  text,                              -- storage path of the saved result
  output_attempt smallint,                       -- which attempt's output is the real one
  finished_at timestamptz,
  primary key (job_id, stage)
);
```

The `check (attempts between 0 and 3)` means a fourth attempt cannot even be recorded, whatever
the code does. `approval` is `skipped` for autopilot jobs.

### Claim (one short transaction, a SQL function `claim_job(worker text, max_running int)`)

```sql
-- 1. candidates, oldest first, skipping rows other workers hold
for cand in
  select j.id, j.owner_id from jobs j
   where j.status = 'queued' and j.run_after <= now()
   order by j.created_at
   for update skip locked
   limit 20
loop
  -- 2. serialise per owner; skip the owner if another worker is deciding for it
  perform 1 from creators where id = cand.owner_id for update skip locked;
  continue when not found;
  -- 3. the per-owner limit (REQ-PROD-56); extra jobs simply stay queued
  continue when (select count(*) from jobs
                  where owner_id = cand.owner_id and status = 'running') >= max_running;
  -- 4. take it: new fence, lease, and count the attempt now (section 4)
  update jobs set status = 'running', lease_owner = worker, fence = fence + 1,
                  lease_expires_at = now() + interval '2 minutes'
   where id = cand.id;
  update job_stages set status = 'running', attempts = attempts + 1
   where job_id = cand.id
     and stage = (select stage from job_stages where job_id = cand.id
                   and status in ('pending','running','failed') order by position limit 1);
  return cand.id;   -- the worker reads the job, its fence and its current stage
end loop;
return null;
```

If the attempt update would make `attempts` 4, the `CHECK` fails; the function catches that and
instead marks the job `failed` (next section). `MAX_CONCURRENT_JOBS` is passed in from the one
config constant.

### Heartbeat

Every 20 seconds while working: `update jobs set lease_expires_at = now() + interval '2 minutes'
where id = $job and fence = $fence and status = 'running'`. Zero rows means the worker has lost
the job (fenced out): it stops at once and writes nothing more. The same heartbeat extends the
job's open ledger reservations (`ledger-patterns.md`, section 5). Lease length and heartbeat
interval **(pending)**: 2 minutes / 20 seconds proposed; they must be longer than the longest
pause between heartbeats (a blocking ffmpeg call must not stop the heartbeat thread).

### Finishing a stage

In one transaction, guarded by `fence`:

1. The output is already uploaded to `jobs/<job>/<stage>/attempt-<n>/`.
2. `update job_stages set status = 'done', output_ref = $path, output_attempt = $n,
   finished_at = now() where job_id = $job and stage = $stage`, only if
   `jobs.fence = $fence` (join or prior check in the same transaction).
3. Settle the stage's reservation (`ledger-patterns.md`); its unique `(job_id, stage)` charge
   makes a second settle harmless (`REQ-PROD-51`).
4. If the next stage is `approval` (manual flow): `status = 'waiting_approval'`, lease cleared.
   If it was the last stage: `succeeded`. Otherwise the worker may go straight on to the next
   stage under the same lease (each stage still counts its own attempt).

### Failure, expiry, and the hard maximum (`REQ-PROD-50`)

- A stage throws: in one transaction, mark the stage `failed`, release its open reservation,
  set the job back to `queued` with `run_after = now() + backoff` (for example 10 s × 2^attempt
  plus random jitter, from the Stripe advice).
- A lease expires: the sweeper (Supabase Cron, every minute) runs
  `update jobs set status = 'queued', lease_owner = null where status = 'running' and
  lease_expires_at < now()`, and releases those jobs' open reservations. The next claim counts
  the next attempt.
- A stage reaches 3 attempts and fails again (or cannot start a 4th): in one transaction set the
  job `failed` with a creator-readable `failure_reason`, release all open reservations and
  reverse every charge of the job (`ledger-patterns.md`, "Refused or failed job"), and insert an
  alert row (or call the alert hook) for the team. Nothing retries a `failed` job.
- A refusal (`REQ-PROD-52`): same as above but `status = 'refused'` and the model's reason shown.
  A refusal is not retried.

### Resume after a crash (`REQ-PROD-49`)

The new worker claims the job, finds the first stage that is not `done`, loads every earlier
stage's `output_ref` from storage, and runs only that stage. Finished stages are never redone
because `done` rows are skipped. Test: let a worker's lease expire while it is in `render`, claim
with a new worker, and assert that `screen` to `voice` are not rerun and that `render` runs again
with `attempts = 2`.

### Tests the Implementer should write

- Two workers claim at once with one queued job: exactly one gets it.
- `MAX_CONCURRENT_JOBS = 2`, five jobs for one creator, many workers: never more than 2 running
  for that creator; the other 3 stay `queued` and run later; another creator's jobs are not held
  back.
- A stage that always throws runs exactly 3 times, then the job is `failed`, the cap shows no
  spend from the job, and an alert row exists.
- A worker whose lease expired cannot finish its stage (fence mismatch) and its late upload is
  ignored.
- Resume: finished stages are not rerun (count calls on stand-in stage handlers).
- A `waiting_approval` job is never claimed and does not count towards the limit.
