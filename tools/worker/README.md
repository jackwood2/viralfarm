# tools/worker — the worker process

`node --import tsx tools/worker/run-worker.ts` (REAL: Anthropic and ElevenLabs, charged to creators' credits), or
`--dry` (a scripted model, stand-in voice and renderer: spends nothing). What it runs and every setting it reads are in
the header of `run-worker.ts`. This file says how to run it so that it stays up (REQ-TECH-93: "no single failure takes
the rest down, and everything recovers by itself"; docs/handover/fix-chaos-findings.md).

## A supervisor must restart it

Nothing in this repository restarts a program that ended. The host's process manager (systemd, a container platform's
restart policy, ...) must:

- **restart the worker whenever it ends** (any exit code), after a short pause (1 to 5 s), without limit. It ends by
  itself only on a setting it refuses at start (exit 2: fix the setting) or a fault in its own code (exit 1);
- **stop it with SIGTERM** and wait at least `WORKER_STOP_GRACE_MS + WORKER_PROXY_CLOSE_GRACE_MS` plus a margin
  (defaults 20 s + 30 s: **give it 60 s**) before SIGKILL. On SIGTERM it takes no new work, hands each running turn over
  at its next save point, lets requests to the model in flight finish and be charged, marks its heartbeat stopped, ends;
- run **one worker per `WORKER_DATA_DIR`** (its workspaces, scratch folders and the billing proxy's spill file).

A worker killed without the grace loses nothing saved: its turns are taken up by another worker after their lease
(`PROJECT_LEASE_MS`), reported as crashed, and what it left on its disk is removed when it starts again
(`sweep-disk.ts`).

## The database away

The worker never ends because the database is away (lib/db's `guardPool`: a connection that fails, idle or in use,
fails only the statement in flight). Started while the database is down, it waits and says so (`db_waiting` log lines,
GET `/health` answering 503 `waiting_for_database`), trying again with a growing pause up to 10 s; it goes on by itself
when the database answers. While it runs:

| What was in flight | What happens |
|---|---|
| a claim of new work | fails; tried again after a growing pause (up to 10 s); safe: a claim is one transaction, and the lease decides who holds a project |
| a lease renewal | logged; if the lease runs out meanwhile, the turn is aborted (fence) and another worker takes it up from its last save |
| a model call's settlement | kept in memory and in the spill file, retried (lib/gateway C3-1); safe: settled by its call id, once |
| a batch of the conversation's record | kept and written later, IN ORDER (lib/projects/sessions.ts); at the end of the turn, what is still unwritten is given up and the record marked incomplete: the next turn starts from a recap |
| a save of the project's files | the save fails; the turn fails on our side or the next save writes them; nothing is recorded as saved that is not stored (the store reads back each object) |
| a voice or render charge | as lib/voice and lib/render say (their own idempotency keys and alerts) |

When connections failed, the first heartbeat written after the database answers again raises `database_unreachable`
(once for all programs within 2 minutes).

## Health

- GET `/health` on `SCREENING_PORT`: 200 `{ok: true}` when ready, else 503 `{ok: false}` (the state, `waiting_for_database`,
  `starting`, `database_failing` or `stopping`, is only in the worker's log). Unauthenticated, nothing else. While not
  ready, POST `/screen` answers 503 so the web app tries another worker.

## The screening service on the network (`SCREENING_HOST`)

The web app calls each worker's screening service (POST `/screen`, bearer `SCREENING_SECRET`). On one machine it stays
on 127.0.0.1; when the web app runs elsewhere (Vercel) it must reach the worker over the internet.

- **Only `SCREENING_PORT` may be exposed, and only through TLS** (the host's TLS terminator in front of it; the service
  itself speaks plain HTTP and the bearer would otherwise travel in clear).
- **The billing proxy (the gateway) must never be exposed.** It listens on 127.0.0.1 on a port of its own, whatever
  `SCREENING_HOST` says (`tests/worker-screening-listener.spec.ts` checks every other listener of the worker is on
  127.0.0.1 and refused on a non-loopback address). Do not map any other port of the worker.

| Setting | Default | What |
|---|---|---|
| `SCREENING_HOST` | `127.0.0.1` | the screening listener's bind address: `0.0.0.0` or `::` to take requests from other machines (`::1` allowed; anything else refused at start). Applies to this listener only |
| `SCREENING_MAX_BODY_BYTES` | 67108864 (64 MiB) | the largest request: one creator message (8,000 characters) with its reference pictures (`REFERENCE_MAX_COUNT`, 10, each reduced on arrival) in base64, plus overhead. Past it 413, by the declared length before reading or as soon as a chunked body passes it |
| `SCREENING_RATE_PER_SOURCE_PER_MINUTE` | 120 | requests from one source address in a minute, every request counted (429 past it). Behind a proxy the source is the proxy's address unless it passes connections through: then the global limit is what holds |
| `SCREENING_RATE_PER_MINUTE` | 600 | authenticated screening requests in all, per minute (429) |
| `SCREENING_HEADERS_TIMEOUT_MS` | 10000 | time to send the headers (408 and closed past it) |
| `SCREENING_REQUEST_TIMEOUT_MS` | 120000 | time to send the whole request |

Every default is a placeholder. The order of the checks, none reading the body before the last: the path (only POST
`/screen` and GET `/health` exist: 404), the source's rate, `/health` answered, the bearer (hashed and compared in
constant time; missing or wrong: 401, the body never read, the connection closed), the global rate, ready (else 503),
the declared length, then the body up to the bound. Nothing of a request's content is logged: a failed screening is
logged by its kind only (`screening.failed`).
- Its heartbeat (`program_heartbeats`, program `worker`, every `HEARTBEAT_SECONDS`): turns running, and what its billing
  proxy saw of the model provider in the last minute. lib/ops' `watch_programs` raises `program_died`, `program_down`,
  `clock_skew`, `model_provider_failing`, `model_provider_slow` from it.

## Settings added for REQ-TECH-93 (every default a placeholder)

| Setting | Default | What |
|---|---|---|
| `WORKER_MAX_TURNS` | 4 | turns this worker runs at once. Bound: memory. One Agent SDK program measured at 230 MB peak resident (median of 169 in the chaos runs, at most 236 MB; short turns with a stand-in model); give `(memory for the worker - 300 MB) / 250 MB` |
| `CREATOR_MAX_RUNNING_TURNS` | 2 | turns of ONE creator in progress at once across every worker (so one creator's stuck work never holds every place) |
| `SESSION_RECORD_FLUSH_MS` | 20000 | at a turn's end, how long to wait for record batches the database has not taken |
| `MODEL_UPSTREAM_URL` | `https://api.anthropic.com` | the model provider's address for the billing proxy |
| `MODEL_FIRST_BYTE_TIMEOUT_MS` | 60000 | a streamed reply's headers; past it the call is cut (502, charged nothing, raised) and the SDK retries |
| `MODEL_STREAM_STALL_MS` | 120000 | silence inside a streamed reply |
| `MODEL_STALL_TIMEOUT_MS` | 600000 | silence of a non-streamed reply (it sends nothing until complete) |
| `MODEL_SLOW_MS` | 5000 | headers later than this count as slow (`model_provider_slow`); for a streamed reply that is the time to first token (was 20000: a provider taking 6 s before every reply went untold) |
| `MODEL_USAGE_RECORD_SECONDS` | 5 | while a reply streams, the usage it has reported so far is written on its open call at most this often (the input side at once); a call whose worker dies is charged from it |
| `MODEL_USAGE_RECORD_TOKENS` | 1000 | ... or as soon as the output count grew by this many tokens since the last write |
| `WORKER_DISK_SWEEP_SECONDS` | 60 | how often what crashed turns left on the disk is removed (also at start) |
| `HEARTBEAT_SECONDS` | 5 | how often the worker writes its heartbeat |
| `AGENT_COMMANDS` | off | `1` gives the agent its command container (lib/commands; its own settings there) |
