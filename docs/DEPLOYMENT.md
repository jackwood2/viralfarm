# DEPLOYMENT: what runs where, and how to change it

Authoritative over nothing: `docs/REQUIREMENTS.md` wins, decisions are in `docs/DECISIONS-PENDING.md`, and who holds
which part is in `docs/COORDINATION.md`. This page is the map; the detailed steps live in each part's own README, linked
below. Setting NAMES only: no value of a secret belongs in this file, a commit, a pull request or a chat.

Last checked: 2026-12-05, by Jack's session, from outside (curl, the Vercel and Fly command lines). Re-check before
trusting a line marked with a date.

## The parts

| Part | What it is | Runs on | Where to read more | State (2026-12-05) |
|---|---|---|---|---|
| Web app | Next.js in `web/`: the pages, the API routes, the Stripe receiver, the sign-in callback | Vercel, project `clipwell` on Jack's team, region `iad1` | `deploy/vercel/README.md` (on `jalliet/vercel-deploy`), `web/README.md` | Live at **https://clipwell.art** (`www` redirects to it, 308). Health 200. Several product settings not yet set (below) |
| Worker | `tools/worker/run-worker.ts`: takes projects from the queue, runs the agent, holds the Anthropic billing proxy (127.0.0.1 only) and the screening service | Fly.io app `viralfarm-worker`, region `iad`, 1 machine, 2 GB | `deploy/fly/README.md`, `tools/worker/README.md` | Up in **`--dry`** (scripted model, stand-in voice and renderer). Real mode only when Yesh says so |
| Scheduler | `tools/ops/run-scheduler.ts`: periodic tasks, the program watch, alert delivery | Fly.io app `viralfarm-scheduler`, region `iad`, 1 machine, 512 MB | `deploy/fly/README.md`, `tools/ops/README.md` | Up |
| Job containers | The agent's commands and the render, one container per job | Modal (`JOB_HOST=modal`) | `lib/host/README.md`, `docs/handover/modal-adapter.md` | Images built from commit `d13b980`; used only in real mode |
| Database and sign-in | Postgres, Auth (email and password; Google being set up by Yesh) | Supabase, AWS `us-east-1` | `docs/handover/supabase-first-apply.md`, `docs/setup/database-certificate.md` | Migrations applied; only the shared branch's owner applies new ones |
| Project files | Uploads, renders, the agent's working files | Supabase Storage, private bucket `project-files` (`PROJECT_STORE=supabase`) | `tools/storage`, `docs/handover/supabase-storage.md` | In use by the web app and the worker |
| Email sending | Sign-up confirmation and password reset | Resend, domain `clipwell.art`, sender `noreply@clipwell.art`, through Supabase's custom SMTP | `docs/evidence/email-sending.md` | Working: emails arrive, links work (Jack's test, 2026-12-05) |
| Payments | Stripe's hosted pages, **test mode only** | Stripe | `docs/handover/payments.md`, `tools/payments/` | Key set on Vercel; the notice endpoint not yet registered (Yesh) |
| Domain | `clipwell.art` | DNS on Netlify (NS1 name servers) | this page, "Domain and DNS" | Points at Vercel; Resend's records in place; no mail receiving (no MX, decision 131) |

Why this split: decision 118 (the three always-on programs not on Vercel, which has no always-on process; the web app
on Vercel), decision 123 (the agent runs in our own containers, not Anthropic's Managed Agents).

How they reach each other:

- Web app → database: the session pooler (`SUPABASE_DB_URL`), TLS checked against Supabase's root certificate.
- Web app → worker: only the screening service, `SCREENING_URL=https://viralfarm-worker.fly.dev` (port 443, TLS by Fly),
  with a shared bearer secret `SCREENING_SECRET`. The billing proxy is never reachable from outside.
- Worker and scheduler → database: the same pooler, certificate in the image.
- Worker → Modal, Anthropic, ElevenLabs: their APIs, real mode only.
- Every program writes a heartbeat to `program_heartbeats`; the web app's `/api/health/system` reads them.

## Settings, by where they are set

Values come from Yesh, outside the repository. The full lists, with what each does: `web/.env.example` (web app),
`deploy/fly/README.md` (worker and scheduler), `lib/host/README.md` (Modal), `web/local.settings.env` (test values for
the product and limit settings, which have **no default in code on purpose**: a missing one stops the feature that
needs it with an error).

**Vercel, Production** (`vercel env ls production` lists the names):

| Set (2026-12-05) | Not set yet |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`, `DATABASE_CA_FILE`, `APP_ORIGIN`, `PROJECT_STORE`, `PROJECT_STORE_BUCKET`, `SCREENING_URL`, `SCREENING_SECRET`, `STRIPE_SECRET_KEY`, `RESEND_API_KEY` | `STRIPE_WEBHOOK_SECRET`; the plan settings (`STRIPE_PLAN_PRICE_ID`, `PLAN_PRICE_CENTS`, `PLAN_CURRENCY`, `CREDIT_PACKS`, `PLANS`, `PLAN_END_KEEP_CREDITS`); the credit and limit settings (`CREDIT_COVERS_USD_MICROS` and the rest in `deploy/vercel/README.md`); `WEB_DB_POOL_MAX` |

Three that are easy to get wrong:

- **`APP_ORIGIN` must be exactly `https://clipwell.art`.** The server refuses any change (a form, a checkout) whose
  page is not at that address, and builds every emailed link and return address from it. On 2026-12-05 it was still
  the `vercel.app` address and every action on `clipwell.art` got 403.
- **`DATABASE_CA_FILE=/var/task/deploy/vercel/supabase-ca.crt`** on Vercel (the certificate travels with the
  functions); `/app/certs/supabase-ca.crt` in the Fly image. Never `DATABASE_TLS_INSECURE`.
- **The web app and the worker must hold the same** `SCREENING_SECRET`, `PROJECT_STORE`, `PROJECT_STORE_BUCKET` and
  product and limit values.

A changed setting takes effect only on a new build: redeploy after any change (below).

**Fly.io**: secrets with `fly secrets set NAME=value --app <app> --stage`; the rest in the tomls' `[env]`
(`deploy/fly/worker.fly.toml`, `deploy/fly/scheduler.fly.toml`).

**Supabase dashboard** (no setting in the repository; written here so it is not lost):

- Authentication → URL Configuration: Site URL `https://clipwell.art`; Redirect URLs include `https://clipwell.art/**`.
- Authentication → Emails → SMTP: Resend, sender `noreply@clipwell.art`, name `Clipwell`.
- Authentication → Emails → Templates: "Confirm signup" and "Reset password" link to
  `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=email` (or `type=recovery`), not Supabase's default
  link. Why: the link's address matches the sender's domain (the reset email had landed in spam), and it works when
  opened in another browser than the one that asked.
- Authentication → Rate Limits: emails, 50 an hour (keep it under Resend's plan limit).

**Stripe dashboard** (test mode today). The receiver grants credits only when a payment is exactly `PLAN_PRICE_CENTS`
in `PLAN_CURRENCY` (a pack likewise); anything else is recorded and grants nothing. So the dashboard must allow, in the
customer portal and on the payment pages: **no quantity change, no plan switch, no promotion codes, no tax**, or a
creator is charged and granted nothing (`docs/DECISIONS-REVIEW.md`; tax is an open question for an adviser,
`docs/evidence/tax-on-sales.md`). The notice endpoint and its ten events are listed in `deploy/vercel/README.md`.

## Deploying

**Web app.** Today the production deployment is a one-off upload; which branch goes live, and whether pushes deploy
automatically, waits on Yesh. Until then:

    vercel whoami                         # signed in as the account that owns the team
    vercel link --yes --team <team> --project clipwell   # once per checkout; .vercel/ is ignored by git
    vercel deploy --prod                  # a new production build from this checkout
    vercel redeploy <deployment url> --target production --scope <team>   # rebuild the same code, e.g. after a setting changes

Pushes to any branch currently start preview builds that fail at the clone step; harmless, but noise until automatic
deployments are set up.

**Worker and scheduler.** From the repository root, flyctl signed in, the certificate copied to
`deploy/fly/certs/supabase-ca.crt`:

    deploy/fly/deploy.sh scheduler
    deploy/fly/deploy.sh worker            # WORKERS=2 from real mode
    deploy/fly/deploy.sh stop worker       # scale to 0: stops the spending

Stopping: Fly sends SIGTERM and waits `kill_timeout` before killing: **60 s for the worker** (at least
`WORKER_STOP_GRACE_MS + WORKER_PROXY_CLOSE_GRACE_MS` plus a margin, `tools/worker/README.md`) and 40 s for the scheduler
(`deploy/fly/*.fly.toml`). Never lower them. Deploy the worker at quiet times until the failure suite (`REQ-TECH-93`)
shows a deploy charges nothing twice (`docs/DECISIONS-REVIEW.md` R-8).

Switching the worker to real mode is four steps in `deploy/fly/README.md`, and only when Yesh says so (the shared
database also holds the Orchestrator session's test projects; a live worker would run them and spend money).

**Modal images** are rebuilt whenever `worker/` or `engine/` changes (`tools/modal/build-image.sh`); the new ids go into
the worker's settings and `docs/COORDINATION.md`.

**Database changes** are new files in `supabase/migrations/`, applied to the real project only by the shared branch's
owner (`docs/handover/supabase-first-apply.md`).

## Checking it works

From any machine:

    curl -s https://clipwell.art/api/health            # 200 {"ok":true,"build":...}: web server up, database reachable
    curl -s https://clipwell.art/api/health/system     # 200 only if the scheduler's and a worker's heartbeats are fresh
    curl -s https://viralfarm-worker.fly.dev/health    # 200 {"ok":true}: the worker's screening service
    DEPLOY_URL=https://clipwell.art DEPLOY_REQUIRE_HEALTHY=1 npx vitest run tests/req-tech-09.smoke.ts

The smoke test (`REQ-TECH-09`) passed 3 of 3 against `https://clipwell.art` on 2026-12-05; it is on
`jalliet/vercel-deploy`, and only a Verifier sets its row to passing. Also seen that day: a POST whose Origin is
`https://clipwell.art` passes the same-origin check (401 "Please sign in"), other origins get 403; `/auth/callback` with a
bad token lands on `https://clipwell.art/auth/error`.

Fly: `fly logs --app viralfarm-worker --no-tail` (look for `"event":"ready"`, no `refusing to start`) and the same for
`viralfarm-scheduler` (task outcomes `ok`). The restart check is in `deploy/fly/README.md`.

## Watching it

- **Inside**: the scheduler's watch raises alerts (a program died or is down, clock skew, the model provider failing;
  `tools/ops/README.md`). They are delivered to `ALERT_WEBHOOK_URL`, which is **not set**: alerts are recorded, nobody
  is sent them.
- **Outside**: an uptime monitor on `/api/health` and `/api/health/system`, alerting on two failures in a row, is the
  only way to learn that the scheduler or the database is down for everyone. **Not set up**: waiting on Yesh for who
  receives alerts, and where.

## Domain and DNS

`clipwell.art` is at Netlify DNS. Records that matter:

| Name | Points at | For |
|---|---|---|
| `clipwell.art` | Vercel's addresses (A records) | the web app |
| `www.clipwell.art` | Vercel (CNAME) | redirects to `clipwell.art` |
| Resend's DKIM, two SPF CNAMEs on the sending sub-name, DMARC `p=none` | Resend | email sending |

No MX record: nothing sent to an `@clipwell.art` address arrives (support messages live in the app, decision 131; how
to add forwarding later is in `docs/BACKLOG.md`). Moving sending to `auth.clipwell.art`, as Supabase recommends, is a
later step (decision 130).

## Cost

- Fly.io: about USD 0.54 a day with one worker and the scheduler; about USD 0.96 with two workers. Spending limit
  USD 10, shared; the running total is in `docs/COORDINATION.md`.
- Vercel: Jack's Pro plan; nothing paid added.
- Modal, Anthropic, ElevenLabs: billed by them, real mode only. The ElevenLabs key is a free plan, not for commercial
  use: real customers need a paid plan first.
- Supabase: free plan when the project was set up (`docs/handover/supabase-first-apply.md`); its backups cover the
  database, not stored files, and no restore has been tried (`docs/BACKLOG.md`). Resend: the plan's sending limit
  bounds Supabase's email rate limit (above).

## What is waiting, and on whom

| What | On |
|---|---|
| Stripe notice endpoint `https://clipwell.art/api/stripe/webhook` and `STRIPE_WEBHOOK_SECRET` on Vercel, then a redeploy | Yesh |
| The product and limit settings on Vercel (test values from `web/local.settings.env`?), the Stripe plan ids, `WEB_DB_POOL_MAX` | Yesh to confirm, Jack to enter |
| Which branch goes live on Vercel, and automatic deployments (until then the landing page, `REQ-PROD-83`, is not on `clipwell.art`) | Yesh |
| Who receives alerts; then `ALERT_WEBHOOK_URL` and the outside monitor | Yesh, then Jack |
| The worker in real mode, two workers, `EXPECTED_PROGRAMS=worker:2,scheduler:1` | Yesh's word, after the verification pass |
| Google sign-in | Yesh (in progress) |
| Stripe live, real prices, tax, terms and privacy pages | `docs/BACKLOG.md`, "Before real customers pay real money" |
