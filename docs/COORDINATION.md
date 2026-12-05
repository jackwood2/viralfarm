# Coordination: who is working on what

**Read this when you start. Update it before you stop.** It exists so that two people, or two
agents, do not edit the same part at the same time. It is short on purpose. It is authoritative
over nothing: decisions live in `docs/DECISIONS-PENDING.md`, requirements in
`docs/REQUIREMENTS.md`, the current state in `docs/HANDOFF.md`.

Last updated: 2026-12-05, by the Orchestrator session on Yesh's Linux machine
(branch `yesh/overnight-2026-12-04`).

## How to use it

1. Before you change anything, find your work in "Who holds what". If the part you need is held
   by someone else, do not edit it: add a line under "Requests" and work on something else.
2. Take a part by adding a row with your name, the folders, what you are doing, and the date.
3. Work on your own branch. Bring work in through a pull request on GitHub; say in it which
   requirement rows it serves.
4. When you stop, remove or update your row, and push this file.
5. A session cannot see another person's session. This file and GitHub are the only shared
   channel: if it is not written here or in a pull request, the other side does not know it.

## Rules that apply to everyone (from `CLAUDE.md` and `docs/ORCHESTRATION.md`)

- **Requirements first.** A row in `docs/REQUIREMENTS.md` and a row in `docs/RTM.md` naming its
  test, before code. Tests first. Only a separate Verifier marks a row `passing`.
- **Do not add scope.** If it is not in a requirement row, ask Yesh.
- **Never commit a secret**, the Supabase project's reference id, or a path from your own
  machine. Keys live in `.env`, which git ignores.
- **Commit explicit paths** (never `git add -A`). Do not touch `main` without Yesh.
- **Database changes are new migration files**, never edits to one already applied to the
  remote Supabase project (all up to `20261205110300` and the accounts round's are applied;
  see `docs/handover/supabase-first-apply.md` for how one is applied and recorded).
- **Every back-end database connection goes through `lib/db`'s `servicePool`.** On the real
  database anything else connects as the owner and bypasses the access rules.

## Who holds what (right now)

| Who | Folders | Doing | Since |
|---|---|---|---|
| Orchestrator session (Yesh's Linux machine) and its agents | `lib/` (all modules), `tools/worker`, `tools/ops`, `tools/payments`, `tools/modal`, `tools/support`, `tools/storage`, `supabase/migrations/`, `worker/`, `engine/tools`, `tests/` (except as below), `docs/REQUIREMENTS.md`, `docs/RTM.md`, `docs/DECISIONS-PENDING.md`, `docs/HANDOFF.md` | Finishing the failure fixes (charging a reply the provider billed as a worker died), then a full verification pass, then containers on Modal in production settings; after going live, the agent's own program into the project's container (`REQ-TECH-81` to `88`, decision 124). The Fly.io packaging is free to take (below); if nobody has taken it when the verification pass is done, this session does it | 2026-12-04 |
| Orchestrator session | `web/server/`, `web/app/api/`, `web/proxy.ts`, `web/scripts/` | The web app's server side changes with the back end; ask before editing | 2026-12-05 |

## Free to take

Two of these put the product on the internet and can be done by two people at the same time:
the web app on Vercel, and the always-on programs on Fly.io. They touch different folders.

| Part | Where | Notes |
|---|---|---|
| **Putting the web app on a public address** (Vercel, `REQ-TECH-09`) | A Vercel project pointing at `web/`; settings from `web/.env.example` and `web/README.md` | The app builds with `npm --prefix web run build` and imports `../lib`, so the project's root must be the repository root (see `web/next.config.ts`). Needs Node 22. Three settings must stay server-only: the Supabase secret key, the Stripe key, the database address (the app is tested to keep them out of the browser: `tests/req-tech-91.spec.ts`). Add the public address to Supabase's allowed redirect addresses (`/auth/callback`). Pages work without the worker; a video is only made once the worker runs somewhere, which the Orchestrator session is doing on Fly.io. The database needs `DATABASE_CA_FILE` (`docs/setup/database-certificate.md`) |
| **Packaging the always-on programs for Fly.io** (the second deployment task; decision 118) | A NEW folder `deploy/fly/` only: a Dockerfile and a Fly configuration per program, and a short `deploy/fly/README.md` | There are two always-on programs besides the web app: the **worker** (`tools/worker/run-worker.ts`; it takes projects from the queue, runs the agent, and has the billing proxy for Anthropic requests inside it) and the **scheduler** (`tools/ops/run-scheduler.ts`; periodic tasks and alerts). Read `tools/worker/README.md` and `tools/ops/README.md` first: they state what a supervisor must do. Facts to build on: Node 22; both read every setting from the environment (keys as Fly secrets, never in the image or the repository); both connect to Supabase's database through `lib/db` and need `DATABASE_CA_FILE` (`docs/setup/database-certificate.md`: the certificate is public and can be put in the image); stop signal SIGTERM with a grace of 60 seconds for the worker and 40 for the scheduler (Fly's `kill_timeout`); restart always; run TWO workers and ONE scheduler (two schedulers are safe, one is enough); the worker needs `ffmpeg` and room for the agent's program, about 230 MB of memory per turn in progress and `WORKER_MAX_TURNS` of them (4 by default), so plan for about 2 GB; job containers do NOT run on Fly: set `JOB_HOST=modal` (the worker then needs no Docker) with the Modal settings in `lib/host/README.md`; the billing proxy must be reachable only by the worker itself, never from the internet; each program writes a heartbeat to the database, and the web app's `/api/health/system` reports them, so an outside monitor can watch that address. **Do not edit `lib/`, `tools/` or `web/`**: if packaging needs a change there (a setting, a start command), add a line under Requests. Yesh has a Fly.io account and a token on his machine; ask him for access and for the spending limit before creating anything |
| The look of the web app | `web/components/` (the markup and wording), `web/app/globals.css`, page files under `web/app/` that are not under `api/` | What each page does is fixed by `REQ-PROD-73` to `79`; its appearance is free. Do not change what a route returns. The tests drive the pages by their visible text and roles: run `tests/req-prod-73` to `77` and `79` after a change |
| A public landing page with pricing | A new page under `web/app/` | Prices are not decided: use placeholders and say so |
| **A domain name, and an outside monitor** | The domain registrar; a monitoring service of the team's choice | The app needs one public address for Vercel, for Supabase's redirect list, for Google sign-in and for Stripe's notices (`/api/stripe/webhook`). An outside monitor must watch `/api/health` and `/api/health/system`: only something outside can see the web app or the scheduler being down (`tools/ops/README.md`). Who receives alerts, and where, is Yesh's to decide |
| An email-sending service for sign-up and password emails | Supabase's dashboard (custom SMTP) | Until it exists, Supabase delivers those emails only to the project's own team. Evidence: `docs/evidence/production-choices.md` section 2 |
| Google sign-in | Google Cloud and Supabase's dashboard | Steps: `docs/setup/google-sign-in.md` |
| Terms, privacy and refund pages | New pages under `web/app/` | The refund rule follows ElevenLabs (decision 106; `docs/evidence/production-choices.md` section 3) |
| `docs/DEPLOYMENT.md` | That file | It is out of date; the true steps are in the module READMEs and `docs/handover/` |
| Video quality | `lib/runner/instructions.md`, `engine/src/`, `engine/GUIDE.md` | **Yesh leads this himself.** Do not start without him |

## Not to be started without Yesh

Posting to social accounts and scheduling (decision 91: designed for, not built); retiring the
old design's code (`lib/ledger`, `lib/jobs`, `lib/pipeline`, `lib/agent`); real prices; switching
Stripe from test to live.

## Requests (one side asking the other)

_None yet. Add a line: who asks, what, why, the date._

## Recently decided (pointers only)

Decisions 86 to 123 in `docs/DECISIONS-PENDING.md`. The ones most likely to affect someone
joining: sign-in is email and password plus Google through Supabase (95); payments are Stripe's
hosted pages in test mode (92); an email must be confirmed before work (115); deleting a project
only marks it unless a switch is on (97, 101); the agent runs in our own containers, not on
Anthropic's Managed Agents (123); the three always-on programs go to Fly.io and the web app to
Vercel (118); where ElevenLabs has a rule, copy it (106).
