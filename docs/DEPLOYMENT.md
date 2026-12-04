# DEPLOYMENT — the path from this repo to a live service

Authoritative over nothing; `REQUIREMENTS.md` wins. This file says where each part runs, how code
gets there, and how far along that path the repo is. Update it whenever a part is built or a
hosting choice is made.

## The parts and where each runs

| Part | What it is | Where it runs | Requirement | State |
|---|---|---|---|---|
| Web app | Next.js: the pages the creator sees, and the API routes (the control plane: accounts, channels, the ledger, jobs) | Vercel, at a public HTTPS URL | `REQ-TECH-07`, `09` | not built |
| Database and sign-in | Postgres (all app data, the ledger, reservations, the job table) and magic-link Auth | Supabase | `REQ-TECH-10` | SQL in `supabase/migrations/`; no Supabase project yet |
| Video storage | Rendered videos, readable only by their owner | Supabase Storage | `REQ-TECH-11` | not built |
| Worker | One sandboxed container per job: the engine, headless Chromium, ffmpeg, the agent's tools | The worker host, open assumption `A4` | `REQ-TECH-12`, `13` | see `docs/BUILD-PLAN.md` |
| Outside services | The model (agent, timeline, captions), text to speech, Stripe, the posting provider | Theirs; we hold keys | `REQ-TECH-01`–`03`, `06`, `14` | none connected |

The web app never renders a video (`HANDOFF.md`, traps). It writes a job row; a worker picks the
job up. A worker holds no database password and no provider key beyond what its job needs
(`REQ-TECH-13`).

## How code gets there

1. **Local.** `npm install`, `npm run db:up`, `npm test`. Everything in this repo runs on one
   machine with Docker: Postgres in a container, the worker image built and run locally,
   stand-ins for the model, the voice and payments. This is the only stage that exists today.
2. **Supabase project.** Create the project; apply `supabase/migrations/` to it; turn on
   magic-link sign-in; create the storage bucket. Keys go into Vercel's and the worker host's
   secret stores, never into the repo.
3. **Vercel.** Connect the GitHub repo; each push to `main` builds and deploys the web app. Set
   the environment variables listed below.
4. **Worker host (`A4`).** Build the image in `worker/`, push it to the host's registry, and
   give the web app the means to start a container per job (or have workers poll the job table).
5. **Outside services, one at a time**, each first in its test mode: the model, text to speech,
   Stripe (test keys, then live for the real charge, `REQ-MON-03`), the posting provider (`A2`).
6. **Smoke test against the deployed URL** (`REQ-TECH-09`'s test), then one real job end to end.

## Environment variables

Filled in as parts are built. None may be committed; `.env` is ignored by git.

| Variable | Used by | What |
|---|---|---|
| `DATABASE_URL` | tests, the web app's server side, migrations | Postgres connection string |

## What blocks the next step

- `A4`: no worker host chosen. Candidates and their limits: `docs/evidence/` (worker hosts).
- `A2`, `A3`: posting provider and Stripe mode, Saturday morning.
- No Supabase project or Vercel project exists yet; both need an account holder.
- `PLAN_MONTHLY_CREDITS`, `FREE_TIER_CREDITS`, `MAX_CONCURRENT_JOBS` have no values; they wait
  on one real job's measured cost (`REQ-MON-11`).
