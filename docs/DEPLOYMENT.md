# DEPLOYMENT — the path from this repo to a live service

Authoritative over nothing; `REQUIREMENTS.md` wins. This file says where each part runs, how code
gets there, and how far along that path the repo is. Update it whenever a part is built or a
hosting choice is made.

## The parts and where each runs

| Part | What it is | Where it runs | Requirement | State on the side branch |
|---|---|---|---|---|
| Web app | Next.js: the pages the creator sees, and the API routes (the control plane: accounts, channels, the ledger, jobs) | Vercel, at a public HTTPS URL | `REQ-TECH-07`, `09` | not built |
| Database and sign-in | Postgres (all app data, the ledger, reservations, the job table, heartbeats) and magic-link Auth | Supabase | `REQ-TECH-10` | SQL in `supabase/migrations/`, tested on plain Postgres 17 and under both of Supabase's default-grant sets; **never applied to a real Supabase project** |
| Video storage | Rendered videos and each job's saved stage files, readable only by their owner | Supabase Storage | `REQ-TECH-11` | a storage interface with a local-folder implementation (`lib/pipeline/`); no Supabase implementation |
| Workers | A long-running process that claims job stages and drives one sandboxed container per job | **Modal** first, AWS EKS later (`docs/DECISIONS-PENDING.md` 63) | `REQ-TECH-12`, `13`, `58` | the worker image builds and runs locally; `lib/host/` has the interface and a hardened local Docker host; **Modal chosen as the first host (2026-12-04), its adapter not yet written** |
| Scheduler | One long-running process running lease expiry, the stuck-job sweep and alert delivery, each with a heartbeat | Beside the workers (Vercel has no always-on process) | `REQ-TECH-64` | built in `lib/ops/`; not deployed |
| Outside services | The model (agent, timeline, captions), text to speech, Stripe, the posting provider, the alert address | Theirs; we hold keys | `REQ-TECH-01`–`03`, `06`, `14`, `63` | stand-ins only; no real model runner, no voice provider, no Stripe, no posting |

The web app never renders a video (`HANDOFF.md`, traps). It writes a job row; a worker picks the
job up. A worker holds no database password and no provider key beyond what its job needs
(`REQ-TECH-13`).

## How code gets there

1. **Local.** `npm install`, `npm run db:up`, build the worker image (the command is in
   `worker/README.md`), `npm test`. Everything in this repo runs on one machine with Docker:
   Postgres in a container, the worker image built and run locally in a hardened container,
   stand-ins for the model and the voice. **This is the only stage that exists today.** The
   whole test suite takes many minutes because it renders video; `docs/verification/` says which
   tests are expected to fail and why.
2. **Supabase project.** Create the project; apply `supabase/migrations/` to it; turn on
   magic-link sign-in; create the storage bucket. Keys go into Vercel's and the worker host's
   secret stores, never into the repo.
3. **Vercel.** Connect the GitHub repo; each push to `main` builds and deploys the web app. Set
   the environment variables listed below.
4. **Worker host: Modal** (chosen 2026-12-04; why, and the later move to EKS, is
   `docs/DECISIONS-PENDING.md` 63; the facts are `docs/evidence/modal-sandboxes.md`). See
   "Getting the workers onto Modal" below. The worker process and the scheduler still need
   somewhere always on (not Vercel; not yet chosen).
5. **Outside services, one at a time**, each first in its test mode: the model, text to speech,
   Stripe (test keys, then live for the real charge, `REQ-MON-03`), the posting provider (`A2`).
6. **Smoke test against the deployed URL** (`REQ-TECH-09`'s test), then one real job end to end.

## Getting the workers onto Modal

Nothing here is done yet. In order:

1. **Account (Yesh).** Sign up at modal.com; a payment method is required. Starter includes $30
   a month of credits and allows 250 containers and 10 GPUs at once. Create a token and put
   `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` in `.env` (never in the repo or a chat). Say what
   may be spent on measurements.
2. **A registry for the image.** Modal cannot take a locally built image; it pulls from a
   registry. Push `worker/`'s image to one (GitHub's or AWS's), private, pinned by digest, and
   give Modal the registry login as a Modal Secret.
3. **Measure before building further**, because these decide the design:
   - does headless Chrome get real GPU rendering on a GPU Sandbox (the flags to try are in the
     evidence file, section 4)? Modal documents nothing about this;
   - software render speed per frame at 4, 8 and 16 cores;
   - start time for the 2.5 GB image, first pull and after.
4. **The adapter.** A Modal implementation of `lib/host`'s interface using the npm package
   `modal` (needs Node 22 or later): `blockNetwork` on, hard CPU and memory limits, a lifetime
   limit, files in and out as an archive read through our own checked reader. What Modal cannot
   give and we must handle or accept: it always runs as root (drop privileges inside the
   container, untested), no process limit, a fixed disk quota.
5. **Run the host's requirement tests against it** (`REQ-TECH-41`–`43`), then one job end to end.
6. **Decide the render's shape from the measurements:** one GPU container, or the render split
   across many CPU containers and joined (already built). The render stage alone could run as a
   Modal Function at a third of the Sandbox price; that needs a small Python piece.
7. **Later, at volume: AWS EKS.** A Kubernetes adapter behind the same interface, with our own
   isolation layer for agent-written code. Not started; not needed to launch.

## What must be running for no job to get stuck

From the Verifiers' reports (`docs/verification/`). All of it is built as functions; none is
deployed.

1. **Workers** calling `claimNextStage` continually, renewing their leases, passing each
   stage's worst-case cost, and never passing a clock.
2. **The scheduler** (`lib/ops`' `runScheduler` with `opsTasks`), one process, with its own database
   pool of at least 8 (it refuses to start on a smaller one) and outbound HTTPS to the alert address. It runs:
   - `expireLeases` about every minute (half of `LEASE_SECONDS`): ends dead workers' attempts
     and wakes jobs waiting for budget;
   - `sweepStaleJobs` every 1 to 5 minutes: fails stuck jobs and releases what ended jobs
     still hold. Never the ledger's own `sweepStaleReservations` in its place;
   - `deliverAlerts` every few seconds.
3. **Someone reading the alerts**, at the address in `ALERT_WEBHOOK_URL`. Without one, alerts
   stay undelivered and the health report says so.
4. `lib/ops`' `health()` looked at, or polled: it flags a scheduler task that has not run
   within twice its interval, leases that ran out, old reservations, and any stored total that
   disagrees with the ledger.

Supabase Cron cannot run these directly (it runs SQL; they are TypeScript). It could call an
authenticated HTTP endpoint that runs one task, which is not built
(`docs/evidence/supabase.md`, section 8).

## Environment variables

Filled in as parts are built. None may be committed; `.env` is ignored by git.

| Variable | Used by | What |
|---|---|---|
| `DATABASE_URL` | tests, the control plane, workers' control side, the scheduler, migrations | Postgres connection string. Never given to a job's container |
| `PLAN_MONTHLY_CREDITS`, `FREE_TIER_CREDITS` | the ledger (`REQ-MON-11`) | **no value decided**; cap changes throw until set |
| `MAX_CONCURRENT_JOBS` | jobs (`REQ-PROD-56`) | **no value decided**; claiming throws until set |
| `CREDIT_USD_MICROS`, `RESERVATION_MAX_AGE`, `OPERATION_TIMEOUT` | the ledger | 10000 (decided, `REQ-PROD-43`); the other two are placeholders |
| `LEASE_SECONDS`, `BUDGET_RECHECK_SECONDS` | jobs | placeholders |
| `AGENT_<STAGE>_MAX_ROUNDS`, `AGENT_<STAGE>_MAX_TOKENS`, `AGENT_MODEL`, `PRICE_*` | the agent's ceilings and prices (`REQ-PROD-48`) | placeholders; prices are from `docs/evidence/provider-prices.md`, not yet spot-checked |
| `MIN_VIDEO_SECONDS`, `MAX_VIDEO_SECONDS` | timeline validation, the render | 15 and 90, proposed |
| `ENCODE_QP`, `DRAFT_SCALE`, `DRAFT_FPS`, `SYNC_TOLERANCE_MS`, `PAGE_READY_TIMEOUT`, `FRAME_TIMEOUT` | the render (`worker/config.mjs`) | placeholders; `ENCODE_QP` decides the file size (`docs/DECISIONS-PENDING.md` 32) |
| `JOB_CPUS`, `JOB_MEMORY_MB`, `JOB_PIDS`, `JOB_*_DISK_MB`, `JOB_SHM_MB`, `JOB_MAX_SECONDS`, `JOB_WORK_FILES`, `JOB_COPY_OUT_MAX_MB`, `JOB_COPY_OUT_MAX_FILE_MB`, `WORKER_IMAGE` | the job container's limits (`lib/host/config.ts`). Each limit can be set for one stage as `JOB_<STAGE>_<NAME>` (for example `JOB_RENDER_CPUS`), which wins over the plain name | placeholders. Measured: the 7-second sample's final render took 488 s and 3.1 GiB on 2 processors, so the render stage needs more than the defaults (`docs/DECISIONS-PENDING.md` 47) |
| `AUDIO_START`, `DRAFT_MATCH_MAX`, `DRAFT_MATCH_LOCAL_MAX`, `DRAFT_MATCH_FRAMES`, `TIME_CHECK_STRIDE`, `MIN_FRAME_WIDTH` | the render (`worker/config.mjs`) | `AUDIO_START` is decision 42; the rest are placeholders |
| `ALERT_WEBHOOK_URL` and the intervals in `lib/ops/config.ts` | the scheduler | no address chosen; a webhook address is itself a secret |
| `ALERT_BLOCKING_ATTEMPTS` | alert delivery | 3, placeholder (`docs/DECISIONS-PENDING.md` 62) |
| `AGENT_COUNT_MARGIN_PPM`, `AGENT_COUNT_MARGIN_TOKENS` | the agent's cost gate | 20000 (2%) and 0; a guess, not measured (`docs/DECISIONS-PENDING.md` 61) |
| `ENGINE_BROWSER` | the engine's page opener | `chrome` on a developer machine, `swiftshader` inside the worker image |
| `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | the Modal host adapter (not yet written) | from Yesh's Modal account; the image registry's login is stored in Modal as a Secret |
| An Anthropic API key, a voice provider key, Stripe keys, the posting provider's key, Supabase keys | not read by any code yet | to be named when each part is built |

## Before the day: things that take lead time

From `docs/evidence/supabase.md` (Supabase's own documentation, read 2026-12-04; nothing was tried on a live project):

- **Sign-in email will not reach the customer with Supabase's built-in mail.** It sends only to members of the Supabase project's team (anyone else gets "Email address not authorized") and at most 2 emails an hour for the whole project. **A custom SMTP sender must be set up before the customer can sign in** (`REQ-PROD-38`); it is allowed on the free plan.
- A magic link works once and expires after 1 hour; a user can ask for one every 60 seconds.
- Free plan: a project pauses after a week without activity; a stored file can be at most 50 MB; no branches for trying a migration. The first paid plan is from $25 a month.
- A connection string connects as `postgres`, which bypasses row-level security and owns the tables. So the server's own code is limited by the database's triggers, not by grants; and the choice between the direct connection and the pooler matters for a Vercel function (see the evidence file, section 6).
- Whether the project has Supabase's old or new default grants must be read from the real project (the documentation and an announcement disagree); the migrations are being changed to be safe under either.

From `docs/evidence/platform-upload-limits.md` (the platforms' and Ayrshare's own pages, read 2026-12-04 through a summarising tool; open the page before hard-coding a number):

- **A TikTok post from an unaudited app is private.** TikTok's API lets an unaudited client post only as visible to the poster, for 5 users a day. A public TikTok post on the day needs an audited app of our own, or whatever approval Ayrshare holds (not confirmed either way).
- **File size, not length, is the limit that binds.** At the encoder's present bitrate a 15-second video is about 34 MB and a 90-second one about 202 MB (our arithmetic). Supabase's free plan stores at most 50 MB a file, and Ayrshare's simple upload route takes 30 MB; its URL route takes far more. So videos must be handed to the posting provider by URL, and either the storage plan or the bitrate has to change (`docs/DECISIONS-PENDING.md` 32, 36).
- The posting provider pulls the video from a URL, so the private storage must be able to issue a link that is https, ends in `.mp4`, does not redirect, and stays valid for the pull (`REQ-TECH-11`).
- Instagram needs a professional account; all three platforms have a setting for labelling AI-made content.

## What blocks the next step

- `A4`: Modal chosen; it needs Yesh's account and tokens, then the measurements and the adapter above.
- `A2`, `A3`: posting provider and Stripe mode, Saturday morning.
- No Supabase project or Vercel project exists yet; both need an account holder.
- `PLAN_MONTHLY_CREDITS`, `FREE_TIER_CREDITS`, `MAX_CONCURRENT_JOBS` have no values; they wait
  on one real job's measured cost (`REQ-MON-11`).
