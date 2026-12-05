# Putting the web app on Vercel

This serves `REQ-TECH-09`: the web app (`web/`) runs on Vercel at a public HTTPS address. The proof is
`tests/req-tech-09.smoke.ts`, which runs against that address. The Vercel account belongs to Jack. Nothing here holds a
secret: setting NAMES only, and the people who own the values enter them in Vercel themselves.

Held by others, so not touched by this work: `web/server/`, `web/app/api/`, `web/proxy.ts`, `web/scripts/` (the
Orchestrator session), `lib/`, `tools/`, `supabase/migrations/`, `deploy/fly/`.

## What was checked on a developer machine (2026-12-05)

- `npm ci && npm --prefix web ci`, then `npm --prefix web run build`, passes with no setting in the environment (Next.js 16.5.0, Node 22 target).
- `tests/req-tech-91.spec.ts` passes (5 of 5): no page, script or answer holds the Supabase secret key, the Stripe key or the database address.
- A local build with the Vercel CLI (`vercel build`) passes with the project settings below. It produces Node 22 functions that carry `pg`.
- A repository-root project does NOT work: Vercel looks for `next` in the root `package.json`, and `next` is only in `web/package.json`. The build stops with "No Next.js version detected". So the project's Root Directory is `web`, with the option that keeps files outside it. The app needs `../lib` and the root `node_modules`, and that option provides them.
- No `vercel.json` is needed, so none is added. Everything sits in the project's settings below. (If the team prefers the settings in the repository, a `web/vercel.json` holding the same install command would do it. It would have to sit in `web/`, because Vercel reads the file from the Root Directory.)

## Before anything is created

These were asked before any Vercel project was created or linked. None exists yet.

1. Whose team? Jack's. He logs in to the Vercel CLI himself (`vercel login`, then `vercel link`), or adds the person who will. Nobody pastes a token anywhere. (Answer, 2026-12-05: Jack's team, Jack logs in.)
2. Spending limit? Jack has a Vercel Pro account and no limit has been stated. Stay within what the plan includes, add no paid extras, and ask Jack to check that Spend Management shows a cap he accepts. Record what the project costs. (Pro also removes the Hobby plan's bar on commercial use.)
3. Who enters the production values? Jack, in the Vercel dashboard (Settings, Environment Variables) or with `vercel env add <NAME> production`. Values reach him from Yesh outside the repository, and never go in chat, in a commit or in a pull request. (Answer, 2026-12-05: Jack, in the dashboard.)

## Project settings

| Setting | Value |
|---|---|
| Framework preset | Next.js |
| Root Directory | `web` |
| Include source files outside of the Root Directory in the Build Step | on |
| Node.js version | 22.x |
| Install command (override) | `cd .. && npm ci && npm --prefix web ci` |
| Build command | leave the default (`next build` through `npm run build` in `web/`; same as `npm --prefix web run build`) |
| Output directory | leave the default |
| Functions region | `iad1` (Washington DC), the nearest to the database in AWS `us-east-1` |
| Git | connect `jackwood2/viralfarm`, production branch as Yesh chooses; turn automatic deployments off until he says which branch goes live |

The install command runs the repository's root install as well, because `lib/` imports `pg` and `zod` from the root
`node_modules`.

Deployment Protection: with Vercel's default (Standard), the long per-deployment addresses ask for a Vercel login. The
project's own production address (`<project>.vercel.app`) stays public. Run the smoke test against that one.

## Setting names

Names only. Source of truth: `web/.env.example`, and the web app's list in `web/scripts/run.mjs`. Set all of them for the
Production environment. The ones marked server only are never given a `NEXT_PUBLIC_` prefix and never reach a browser
(`tests/req-tech-91.spec.ts` proves it for the Supabase secret key, the Stripe key and the database address).

Supabase and the database:

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`): the public key
- `SUPABASE_SERVICE_ROLE_KEY`: the secret key, server only
- `DATABASE_URL` (or `SUPABASE_DB_URL`): the session pooler address, server only
- `DATABASE_CA_FILE`: see "The database certificate" below
- `WEB_DB_POOL_MAX`: optional; the default is 8 per running function, which many parallel functions can add up past the pooler's limit, so ask the Orchestrator session for a value

The app:

- `APP_ORIGIN`: the public address, for example `https://<project>.vercel.app`, no trailing path
- `PROJECT_STORE=supabase` and `PROJECT_STORE_BUCKET=project-files`: the same two as the worker (Vercel has no writable disk, so `local` does not work here)
- `SCREENING_URL`: the worker's screening service address (Fly.io, port 443)
- `SCREENING_SECRET`: 32 or more characters, the same value as on the worker, server only. The Fly.io side generates it and passes it to whoever enters it here, outside the repository
- `MEDIA_LINK_SECONDS`: optional
- `TEAM_MEMBERS`: optional; empty means nobody sees the team's page
- `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL`, `PORTAL_RETURN_URL`: optional return addresses

Stripe, test mode only:

- `STRIPE_SECRET_KEY`: server only
- `STRIPE_WEBHOOK_SECRET`: server only, from the endpoint's page in Stripe
- `STRIPE_PLAN_PRICE_ID`, `PLAN_PRICE_CENTS`, `PLAN_CURRENCY`, `CREDIT_PACKS`, `PLANS`, `PLAN_END_KEEP_CREDITS`

Credits and limits (product values; `web/local.settings.env` holds the test values, and Yesh decides the real ones):

- `CREDIT_COVERS_USD_MICROS`, `CREDITS_PER_USD`, `PLAN_MONTHLY_CREDITS`, `FREE_TIER_CREDITS`, `FREE_ALLOWANCE_ACCOUNTS`, `ROLLOVER_CAP_CREDITS`, `BOUGHT_CREDITS_MONTHS`
- `REFERENCE_MAX_PIXELS`, `REFERENCE_MAX_COUNT`, `CODE_MAX_FILES`, `CODE_MAX_FILE_BYTES`, `CODE_MAX_TOTAL_BYTES`, `VOICE_MAX_FILES`, `VOICE_MAX_FILE_BYTES`, `VIDEO_MAX_BYTES`, `PROJECT_LEASE_MS`, `OPEN_MODEL_CALL_ALERT_MINUTES`
- `CHECKOUT_LIMIT`, `CHECKOUT_LIMIT_WINDOW_SECONDS`, `POLL_BURST`, `POLL_PER_SECOND`

Not set on Vercel: `MEDIA_LINK_SECRET` (the local store only), `DATABASE_TLS_INSECURE` (never on a deployment), and every worker setting (`ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `MODAL_*`, `AGENT_*`, `VOICE_*`).

## Supabase: the redirect address

In the Supabase dashboard, Authentication, URL Configuration:

- Site URL: the public address.
- Redirect URLs: add `https://<public address>/auth/callback`.

Sign-in with email and password returns through that path. For Google sign-in, the steps in `docs/setup/google-sign-in.md`
still apply and use Supabase's own callback address, which does not change.

## The database certificate (`DATABASE_CA_FILE`)

`docs/setup/database-certificate.md` tells the owner to keep Supabase's root certificate outside the repository and point
`DATABASE_CA_FILE` at it. A Vercel function has no folder outside the deployment, and a setting holds text, not a file.
So the public certificate is committed here and shipped with the functions:

- `deploy/vercel/supabase-ca.crt`: the file the owner downloaded from Supabase's dashboard (Database settings, SSL
  Configuration). Its subject is `CN=Supabase Root 2021 CA`, it is valid until 26 April 2031, and its SHA-256 fingerprint
  matches the one in `docs/setup/database-certificate.md` (`80:70:25:AD:50:D4:ED:21:...:E6:CA:FA`). It is a public
  certificate: no private key (checked).
- `web/next.config.ts` lists it in `outputFileTracingIncludes`, so every function carries it. A local build shows it in the
  health route's trace.
- Set `DATABASE_CA_FILE=/var/task/deploy/vercel/supabase-ca.crt` on Vercel. Vercel puts the repository root at
  `/var/task`. This path is not yet seen working on a real deployment: the first deployment with the database settings
  in place proves it (`/api/health` answers 200), and if it does not, the path is the first thing to check.

This differs from the page's advice to keep the file out of the repository, so it is a decision for Yesh, listed in the
pull request. The other way, if he prefers it, is a change in `lib/db` that takes the certificate's text from a setting
(for example `DATABASE_CA_PEM`), requested in `docs/COORDINATION.md`.

Never set `DATABASE_TLS_INSECURE=1`.

## Stripe

Register an endpoint in Stripe's test mode:

- URL: `https://<public address>/api/stripe/webhook`
- Events: the ones `lib/payments` handles: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded`, `charge.dispute.created`
- Copy the endpoint's signing secret into `STRIPE_WEBHOOK_SECRET` yourself in Vercel.

The route needs no sign-in (Stripe proves itself by its signature). Live mode stays off: the receiver refuses it.

## Deploy and check

With the settings and values in place, and after the people above agree:

    vercel login                      # the person who owns the access, in their own terminal
    vercel link                       # choose the Vercel team and project; commits nothing (the .vercel folder is ignored by git)
    vercel deploy --prod              # or a push, once automatic deployments are on

Then, from any machine:

    DEPLOY_URL=https://<public address> npx vitest run tests/req-tech-09.smoke.ts

The test checks that the sign-in page loads over HTTPS and that `/api/health` answers. Once the database settings and the
certificate are in place, add `DEPLOY_REQUIRE_HEALTHY=1` to demand `200` and `{ok: true}` as well.

## Domain

`clipwell.art` points at Netlify today (`clipwell.netlify.app`), for a separate site. This work does not change DNS or
add a domain. Moving a domain to this project is Yesh's decision, and he gives the access (`docs/COORDINATION.md`, "Free to take").

## Limits of running on Vercel

- Functions are short-lived. The web app's own heartbeat (`/api/health/system`) comes and goes, so the web app stays out of `EXPECTED_PROGRAMS`, and an outside monitor watches `/api/health` instead (the Orchestrator session's answer, 2026-12-05).
- The polling limit (`POLL_BURST`, `POLL_PER_SECOND`) counts per running function, not per creator across all of them. Across many parallel functions it is looser than it reads. This is `web/server/limits.ts`, held by the Orchestrator session.
- Pages work without the worker. A video is made only once the worker runs on Fly.io.

## Not done by this work

Creating or linking a Vercel project, setting any value, the deploy itself, the Supabase redirect, the Stripe endpoint, the
database certificate, the domain, a landing page, and terms, privacy and refund pages (new scope: requested from Yesh in
`docs/COORDINATION.md`).
