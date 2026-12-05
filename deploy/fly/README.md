# deploy/fly: the always-on programs on Fly.io

Decision 118: the worker and the scheduler run on Fly.io; the web app runs on Vercel. What each program needs from its
supervisor is in `tools/worker/README.md` and `tools/ops/README.md`; this folder only packages them. Requirement rows
served: `REQ-TECH-93` (restarted when it ends, stopped cleanly, failures visible) and, with the web app, `REQ-TECH-09`.
The settings below follow the Orchestrator session's answers in `docs/COORDINATION.md` (2026-12-05).

| File | What |
|---|---|
| `Dockerfile` | One image for both: Node 22, ffmpeg, the back-end modules, the database certificate. No setting or key |
| `Dockerfile.dockerignore` | The build context: only `package*.json`, `tsconfig.json`, `lib/`, `tools/`, `engine/`, `worker/`, `tests/helpers/` (the scripted model `--dry` runs) and the certificate (never `.env`) |
| `worker.fly.toml` | App `viralfarm-worker`: shared CPU, 2 GB, SIGTERM with 60 s, restart always, `--dry`; port 443 only for the screening service |
| `scheduler.fly.toml` | App `viralfarm-scheduler`: shared CPU, 512 MB, SIGTERM with 40 s, restart always, no public address |
| `deploy.sh` | `deploy.sh worker`, `deploy.sh scheduler`, `deploy.sh stop worker` (scale to 0: stops the spending) |
| `.gitignore` | Keeps `certs/` (the certificate copied in before a build) out of git |

Region: `iad` (Ashburn, Virginia), next to the Supabase database (AWS `us-east-1`).

## Dry until Yesh says so

The worker runs with `--dry` (a scripted model, stand-in voice and renderer: spends nothing at the providers). It still
works on the shared database: it takes projects from the queue and runs scripted turns on them. Real mode starts only
when Yesh says so; then:

1. Drop `--dry` from `worker.fly.toml`'s `[processes]`.
2. Set the real-mode secrets and settings (below).
3. `EXPECTED_PROGRAMS = "worker:2,scheduler:1"` in `scheduler.fly.toml`, redeploy the scheduler.
4. `WORKERS=2 deploy/fly/deploy.sh worker`.

## Settings

Not secret, in the tomls' `[env]`: `PROJECT_STORE=supabase`, `PROJECT_STORE_BUCKET=project-files`,
`JOB_HOST=modal`, `WORKER_MAX_TURNS=4`, `AGENT_MODEL=claude-sonnet-5-5`, `SCREEN_MODEL=claude-haiku-5-5`,
`SCREENING_HOST=0.0.0.0`, `SCREENING_PORT=4790`, and the product and limit settings that have no default in code
(`PROJECT_LEASE_MS`, `MEDIA_LINK_SECONDS`, the `*_MAX_*` limits, the credit settings: the values of
`web/local.settings.env`, test values for Yesh to confirm; the web app on Vercel must use the same) (worker); `EXPECTED_PROGRAMS=worker:1,scheduler:1` (scheduler; `web`
left out: on Vercel it runs as short-lived functions). In the image: `DATABASE_CA_FILE=/app/certs/supabase-ca.crt`,
`WORKER_DATA_DIR=/app/tmp/worker`, `NODE_ENV=production`.

Secrets (names only; `fly secrets set NAME=value --app <app> --stage`, values from Yesh, never in a file in this
repository, a commit, a pull request or a log):

| Name | Apps | What |
|---|---|---|
| `DATABASE_URL` | both | The shared Supabase database's session pooler (port 5432) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | both | The project files' store |
| `SCREENING_SECRET` | worker | 32+ random characters, made for this deployment; the same value goes to the web app on Vercel, outside the repository |

Real mode only, worker: `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY` (a paid plan first: the current one is free, not for
commercial use), `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` as secrets; `AGENT_MAX_OUTPUT_TOKENS=16000`,
`RENDER_MODE=sandbox-gpu`, `MODAL_IMAGE_ID=im-o65YVodnGeCT4LjjLo3uJK`, `MODAL_GPU_IMAGE_ID=im-YCIl0sZWmcaag7rhyHLcET`
(built from commit `d13b980`; the Answers section in `docs/COORDINATION.md` has the current ids, which change whenever
`worker/` or `engine/` does), `MODAL_CPU_USD_PER_CORE_SECOND=0.0000131`, `MODAL_MEMORY_USD_PER_GIB_SECOND=0.00000222`,
`MODAL_GPU_USD_PER_SECOND=T4:0.000150`, `MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER=3`, and the rest `lib/host/README.md` lists.

## Steps

1. Install flyctl and log in: `FLY_API_TOKEN` in the environment (never printed).
2. Copy the database certificate to `deploy/fly/certs/supabase-ca.crt` (how to get it and check its fingerprint:
   `docs/setup/database-certificate.md`). git ignores the folder.
3. Create the apps if they are not there: `fly apps create viralfarm-scheduler`, `fly apps create viralfarm-worker`.
4. Set the secrets above with `--stage` (they take effect at the deploy).
5. `deploy/fly/deploy.sh scheduler`, then `deploy/fly/deploy.sh worker`.
6. Check:
   - `fly logs --app viralfarm-scheduler --no-tail`: task results, no `DATABASE_URL is required`.
   - `fly logs --app viralfarm-worker --no-tail`: no `refusing to start`.
   - the heartbeats: in the database, `program_heartbeats` has a fresh row for `scheduler` and for `worker`
     (read-only query), and the web app's `/api/health/system` answers 200 once it is deployed.
7. Restart check: `fly machine restart <id> --app viralfarm-worker --signal SIGTERM` (without `--signal` flyctl sends
   SIGINT), and see `stopping` with `SIGTERM`, `gateway_closed`, exit code 0, then `ready` in the logs.

## Cost (spending limit: USD 10, shared with the other session; record every spend in `docs/COORDINATION.md`)

Machines are billed per second while they run. At Fly's published rates (shared-cpu-1x with 256 MB: USD 0.0030 an hour;
more memory: USD 6 per GB per month; fly.io/pricing-update, read 2026-12-05):

| Program | Machines | Per hour | Per day |
|---|---|---|---|
| worker (2 GB) | 1 (2 from real mode) | about 0.017 each | about 0.42 each |
| scheduler (512 MB) | 1 | about 0.005 | about 0.12 |
| **Now (1 worker)** | 2 | **about 0.022** | **about 0.54** |

USD 10 lasts about 18 days with one worker, about 10 with two. The worker's port-443 service gets a shared IPv4 and an
IPv6 address (no charge; a dedicated IPv4 would be). Stop with `deploy.sh stop worker` and `deploy.sh stop scheduler`.
Modal, Anthropic and ElevenLabs are billed by them, outside this limit.

## The screening service from Vercel

`SCREENING_URL=https://viralfarm-worker.fly.dev` on Vercel, with the same `SCREENING_SECRET`. Port 443 only, TLS by
Fly, forwarded to `SCREENING_PORT` (4790); `SCREENING_HOST=0.0.0.0` binds that listener only (tools/worker/README.md).
The billing proxy stays on `127.0.0.1` and is never exposed. Fly health-checks `/health` every 15 s.

Checked from outside on 2026-12-05 (curl):

| Request | Answer |
|---|---|
| `GET https://viralfarm-worker.fly.dev/health` | 200 `{"ok":true}` |
| `POST /screen`, no bearer / a wrong bearer | 401 / 401 |
| `POST /screen`, the right bearer, an empty body | 200 `{"unavailable":"failed"}` (reached the screener; an empty request is not a screening) |
| `GET /anything` | 404 |
| `http://...:80`, `http://...:4790` | no connection |

Not checked here: a full screening of a real creator's message (it would write to the shared database); that is the
first test once the web app on Vercel is set up.

## Decisions made here that no row settles (for Yesh to confirm)

1. Separate Fly apps for the worker and the scheduler (each scaled and stopped on its own), one image for both.
2. Shared CPU (`shared-cpu-1x`) to stay inside the spending limit; the worker's work is mostly waiting on providers.
3. Dev dependencies installed in the image, because the programs start through `tsx`.
4. The worker's machine is never stopped by Fly's proxy for idleness (`auto_stop_machines = "off"`): it takes work from
   the queue, not from requests.
