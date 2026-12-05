# tools/ops — the scheduler process

`node --import tsx tools/ops/run-scheduler.ts`: lib/ops' scheduler with its tasks (alert delivery, the credit balance's
sweeps, the project files' sweeps, and `watch_programs`). Settings: the header of `run-scheduler.ts`, lib/ops'
`config.ts`, and the table below. This file says how to keep it, and the rest, watched (REQ-TECH-93: "the failure is
visible to the team (an alert or a health reading) within a stated time"; docs/handover/fix-chaos-findings.md).

## A supervisor must restart it

Nothing in this repository restarts a program that ended. The host's process manager must restart the scheduler
whenever it ends (after 1 to 5 s, without limit), stop it with **SIGTERM** and wait at least `SCHEDULER_STOP_GRACE_MS`
(default 30 s) plus a margin (**give it 40 s**) before SIGKILL. The same for the web server (`next start`: SIGTERM, give
it 15 s) and the workers (tools/worker/README.md: SIGTERM, 60 s). Two copies of the scheduler at once are safe (each
task runs under an advisory lock).

Started while the database is down, the scheduler waits, saying so (`waiting for the database` lines), and starts once
the database answers; a connection that fails while it runs fails only that run (logged, and the task's next run goes
on). It never ends because the database is away.

## What the team is told, and when

Every program writes a heartbeat to `program_heartbeats` every `HEARTBEAT_SECONDS` (web, each worker, the scheduler;
supabase/migrations/20261205150500_program_heartbeats.sql). `watch_programs` (lib/ops/watch.ts) runs every
`WATCH_PROGRAMS_INTERVAL_SECONDS` and raises alerts, delivered by `deliver_alerts` like every other:

| Alert | When | Told within (defaults) |
|---|---|---|
| `program_died` | an instance stopped beating without a normal stop (killed, crashed, frozen, machine gone), even if restarted at once | stale 20 s + one look (5 s) + delivery: about 30 s |
| `program_down` | fewer instances of a program beat than `EXPECTED_PROGRAMS` (every worker down, the web server down) | about 30 s |
| `clock_skew` | an instance's clock is more than `CLOCK_SKEW_ALERT_SECONDS` from the database's | one beat + one look: about 10 s |
| `queue_stalled` | work queued longer than `QUEUE_STALL_SECONDS` and no worker took any for as long | `QUEUE_STALL_SECONDS` (120 s) |
| `model_provider_failing` | in the last minute, at least `PROVIDER_ALERT_MIN_REQUESTS` requests to the model and `PROVIDER_FAILING_PERCENT` of them failed (429, 5xx, 529, unreachable, hung) | one beat + one look after the threshold: about 10 s |
| `model_provider_slow` | as above, `PROVIDER_SLOW_PERCENT` of them had their headers after `MODEL_SLOW_MS` | about 10 s |
| `database_unreachable` | connections to the database failed (two or more), told by the first heartbeat written once it answers again; once in 2 minutes | as soon as the database answers |

The same alert about the same thing is not raised again within `WATCH_ALERT_REPEAT_MINUTES`. After an outage of the
database (or of the scheduler), death and absence are judged only after `HEARTBEAT_STALE_SECONDS` of reaching it again.

Not counted here: the voice provider (lib/voice) and Stripe (lib/payments) being slow or failing; their requests are made
in modules this change did not touch. A Stripe or voice outage shows only through their own alerts.

## What only an outside monitor can see

The watch runs inside the scheduler and writes to the database. Nobody inside can tell the team when:

- **the scheduler itself is down** (nobody runs the watch or delivers alerts);
- **the database is down for everyone** (nothing can be written);
- **the web server cannot be reached from outside** (DNS, the host, TLS).

An outside uptime monitor (any service that fetches a URL every minute and notifies a person) must watch:

1. `GET https://<app>/api/health`: 200 `{ok: true, build}` when the web server answers and reaches the database; 503
   otherwise; no answer when the web server is down.
2. `GET https://<app>/api/health/system`: 200 only when, as well, the scheduler's heartbeat and at least one worker's are
   fresh (`HEARTBEAT_STALE_SECONDS`): a 503 here and a 200 above means the scheduler (or every worker) is down.

Both are unauthenticated and reveal nothing but ok / not ok and the build's id. Alert on two failures in a row.

## Settings of the watch (every default a placeholder)

| Setting | Default |
|---|---|
| `EXPECTED_PROGRAMS` | `web:1,worker:1,scheduler:1` (set the real counts: e.g. `web:2,worker:3,scheduler:1`) |
| `HEARTBEAT_SECONDS` | 5 (every program) |
| `HEARTBEAT_STALE_SECONDS` | 20 |
| `WATCH_PROGRAMS_INTERVAL_SECONDS` | 5 |
| `WATCH_ALERT_REPEAT_MINUTES` | 30 |
| `CLOCK_SKEW_ALERT_SECONDS` | 30 |
| `QUEUE_STALL_SECONDS` | 120 |
| `PROVIDER_ALERT_MIN_REQUESTS` | 3 |
| `PROVIDER_FAILING_PERCENT` | 50 |
| `PROVIDER_SLOW_PERCENT` | 50 |
| `CREATOR_MAX_RUNNING_TURNS` | 2 (as the workers read it: work held back by a creator's own limit is not "stalled") |
