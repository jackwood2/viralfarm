# deploy/fly: the always-on programs on Fly.io

Decision 118: the worker and the scheduler run on Fly.io; the web app runs on Vercel. What each program needs from its
supervisor is in `tools/worker/README.md` and `tools/ops/README.md`; this folder only packages them. Requirement rows
served: `REQ-TECH-93` (restarted when it ends, stopped cleanly, failures visible) and, with the web app, `REQ-TECH-09`.

| File | What |
|---|---|
| `Dockerfile` | One image for both: Node 22, ffmpeg, the back-end modules. No setting or key inside it |
| `Dockerfile.dockerignore` | The build context: only `package*.json`, `tsconfig.json`, `lib/`, `tools/`, `engine/`, `worker/` (never `.env`) |
| `worker.fly.toml` | App `viralfarm-worker`: 2 machines, shared CPU, 2 GB each, SIGTERM with 60 s, restart always, no public address |
| `scheduler.fly.toml` | App `viralfarm-scheduler`: 1 machine, shared CPU, 512 MB, SIGTERM with 40 s, restart always, no public address |
| `deploy.sh` | `deploy.sh worker`, `deploy.sh scheduler`, `deploy.sh stop worker` (scale to 0: stops the spending) |

## Cost (spending limit: USD 10, shared with the other session; record every spend in docs/COORDINATION.md)

Machines are billed per second while they run. At Fly's published rates (shared-cpu-1x with 256 MB: USD 0.0030 an hour;
more memory: USD 6 per GB per month; fly.io/pricing-update, read 2026-12-05):

| Program | Machines | Per hour | Per day |
|---|---|---|---|
| worker (2 GB) | 2 | about 0.035 | about 0.84 |
| scheduler (512 MB) | 1 | about 0.005 | about 0.12 |
| **All** | 3 | **about 0.040** | **about 0.96** |

So USD 10 lasts **about 10 days with everything running**. No public addresses are allocated, so none is billed. The image
builds on Fly's builder. Check the real spend in Fly's dashboard (Billing) and stop with `deploy.sh stop worker` and
`deploy.sh stop scheduler` before it reaches the limit. Modal's containers, Anthropic and ElevenLabs are billed by them,
not by Fly, and are outside this limit.

## Dry until confirmed

The worker runs with `--dry` (scripted model, stand-in voice and renderer: spends nothing) until Yesh confirms real mode
against the shared database. In dry mode it still needs `DATABASE_URL`, `SCREENING_SECRET`, `AGENT_MODEL`,
`SCREEN_MODEL` and the store; not the provider keys.

## Secrets (names only; set with `fly secrets set NAME=value --app <app>`, never in a file in this repository)

Both apps:

| Name | What |
|---|---|
| `DATABASE_URL` | The real Supabase database (the session pooler), as the web app uses |
| `DATABASE_CA_PEM_B64` | The database's certificate file, base64 (`base64 -w0 prod-ca-2021.crt`); Fly writes it to `/app/certs/supabase-ca.crt`, where `DATABASE_CA_FILE` points. How to get the file: `docs/setup/database-certificate.md` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PROJECT_STORE_BUCKET` | The project files' store (`PROJECT_STORE=supabase` is set in the toml) |

The worker, as well (it refuses to start without the first five: `tools/worker/run-worker.ts`, `main`):

| Name | What |
|---|---|
| `SCREENING_SECRET` | 32+ characters, the same value as the web app's |
| `AGENT_MODEL`, `SCREEN_MODEL`, `AGENT_MAX_OUTPUT_TOKENS` | The models and output limit, as on Yesh's machine |
| `ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY` | The providers. Only the worker holds them |
| `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `MODAL_IMAGE_ID`, `MODAL_GPU_IMAGE_ID` | Job containers on Modal (`lib/host/README.md`), with the render and price settings there (`RENDER_MODE`, `MODAL_*_USD_*`) |
| `VOICE_*` | lib/voice's settings |

The scheduler, as well:

| Name | What |
|---|---|
| `EXPECTED_PROGRAMS` | How many of each program must be beating, e.g. `web:N,worker:2,scheduler:1`. The web count on Vercel is Yesh's to set |

## Steps

1. Log in: `FLY_API_TOKEN` in the environment (from `.env`; never printed).
2. Set the secrets above on each app (`fly apps create <app>` first if `deploy.sh` has not made it yet).
3. `deploy/fly/deploy.sh scheduler`, then `deploy/fly/deploy.sh worker`.
4. Check: `fly logs --app viralfarm-scheduler` shows `waiting for the database` then task results; the worker's logs show
   no `refusing to start`. Then the web app's `/api/health/system` answers 200 once both heartbeats are fresh.
5. Restart check: `fly machine restart <id> --app viralfarm-worker` and see it come back, with a clean stop in the logs.

## Not done here, and why

- **The web app cannot reach the worker's screening service.** The worker listens on `127.0.0.1` only
  (`tools/worker/run-worker.ts`, `server.listen(port, '127.0.0.1')`), which assumed the web app on the same machine. On
  Vercel it is not. Needs a change in `tools/worker` (a setting for the listening address) and a decision on how Vercel
  reaches it: asked under "Requests" in `docs/COORDINATION.md`.
- **No Fly health check.** For the same reason (`/health` is on 127.0.0.1), Fly cannot ask the worker. Restart always
  and the heartbeats with the outside monitor on `/api/health/system` cover it.
- **The region is `iad`** (Ashburn, Virginia), next to the Supabase database (AWS `us-east-1`).

## Decisions made here that no row settles (for Yesh to confirm)

1. Separate Fly apps for the worker and the scheduler (each scaled and stopped on its own), one image for both.
2. Shared CPU (`shared-cpu-1x`) to stay inside the spending limit; the worker's work is mostly waiting on providers.
3. The certificate as a Fly secret mounted as a file, not copied into the image: the repository keeps no deployment file.
4. Dev dependencies installed in the image, because the programs start through `tsx`.
