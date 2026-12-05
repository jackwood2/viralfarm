# web/ — the preliminary creator web app

Built to `REQ-PROD-38` to `41`, `73` to `77`, `REQ-TECH-91`, `92` (`docs/REQUIREMENTS.md` §3.1.2, §3.1.7, §5.4): plain,
complete in function, its look not judged. Next.js 16 (App Router), React 19, TypeScript, `@supabase/ssr` and
`@supabase/supabase-js`; no UI kit, plain CSS. Its own `package.json`; `npm install` here only.

## How it uses the back end

The server imports the back end straight from `../lib` (`@backend/*` in `tsconfig.json`): `next.config.ts` sets
`turbopack.root` and `outputFileTracingRoot` to the repository's root so those files compile, and leaves `pg` to Node
(`serverExternalPackages`), resolved from the root `node_modules`. Nothing of `lib/` reaches the browser: pages get
plain data from `server/views.ts`.

| Part | Where |
|---|---|
| Sign-in (email and password, Google) through Supabase Auth, sessions in cookies | `proxy.ts`, `server/supabase.ts`, `server/session.ts`, `app/auth/*`, `app/(auth)/*` |
| Who is asking: the verified session only; the account row made once on first sign-in | `server/session.ts` (`requireCreator`, `ensureCreator`) |
| Origin check on every route that changes something; no secret in any answer | `server/http.ts` |
| One pool (lib/db's servicePool): every statement as `service_role`, set per transaction, never per connection | `server/db.ts` |
| Projects, the conversation, the video, credits and paying | `app/(app)/*`, `app/api/*`, `components/*`, `server/views.ts` |
| Stripe's notices, raw body to lib/payments' receiver | `app/api/stripe/webhook/route.ts` |

What every answer carries (`server/headers.ts`, set by `proxy.ts` and by the routes): a content security policy (pages:
`default-src 'self'; script-src 'self' 'nonce-<per request>' 'strict-dynamic'; style-src 'self'; img-src 'self';
media-src 'self' <SUPABASE_URL>; connect-src 'self' <SUPABASE_URL>; font-src 'self'; manifest-src 'self'; frame-src
'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` (+ `upgrade-insecure-requests` on
https); anything under `/api/`: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`),
HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Cache-Control: private, no-store`. Every
page is rendered per request (the nonce).

Bodies (`server/bodies.ts`): a request WITH a body does not go through the proxy (its matcher), because Next.js waits
for the whole body whenever the proxy runs; each route checks the origin and the session first, then reads its body as
it arrives up to what it needs (`readBody`), 413 past it. Polling (`server/limits.ts`, `components/poll.ts`): a bucket
per signed-in user (`POLL_BURST` 40, `POLL_PER_SECOND` 2, per server process), 429 with Retry-After given after a pause;
the project and credits pages send the stamp of what they show (`since`) and get `{unchanged: true}` from one query.
What a creator is told: plain words only (`server/plain.ts`); a withheld detail or a fault goes to the log and an
`alerts` row (`web_detail_withheld`, `web_server_error`, at most one a minute per kind).

The work is done by a separate process, `tools/worker/run-worker.ts` (the project worker, the screening service the
app calls, stop requests, carrying on after credits arrive).

## Run it on this machine

    npm --prefix web install          # once
    npm --prefix web run build
    node web/scripts/run.mjs worker --dry   # or without --dry: REAL model and voice, charged to creators' credits
    node web/scripts/run.mjs web            # http://localhost:3000

`web/scripts/run.mjs` gives each process only the settings it needs, from `web/local.settings.env` (test values) and
the root `.env`. Names: `web/.env.example`.

## The back end's parts it uses (no shims left)

- **Stop** (`app/api/projects/[id]/stop`): lib/projects' `requestStop`. A queued project is taken off the queue; a running
  turn is stopped by the worker within about a second (it polls the turn's stop request): charges stay, files are saved,
  the turn is recorded `stopped`, the project waits for the creator, nothing is raised to the team.
- **The agent's step**: lib/projects' `currentStep` (a fixed label from the last tool's name; never its text or inputs).
- **The video's link** (`server/media.ts`): lib/projects' `videoLink`, signed after the ownership check and counted per
  creator (`project_media_links`), valid `MEDIA_LINK_SECONDS` (at most 900); given again to the same page while more than
  half its life is left. On `PROJECT_STORE=supabase` it is Supabase Storage's signed link; on the local store it is
  lib/projects' `LocalLinkSigner`'s, served here at `/api/media/file` (which also asks for a session). Either is a
  bearer link until it expires.
- **The store** (`server/store.ts`): lib/projects' `projectStoreFromEnv`, the same settings as the worker's:
  `PROJECT_STORE=local` with `PROJECT_STORE_DIR` (the default for tests), or `PROJECT_STORE=supabase` with
  `PROJECT_STORE_BUCKET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.
- **Making an earlier version again**: lib/projects' `requestRemake` (the render tool renders that version's saved code,
  charged as a render; the agent is not asked). Only versions once made into a video are offered.
- **The database pool** (`server/db.ts`): lib/db's `servicePool` (every statement as `service_role`, set per transaction).

## Deleting a project (`REQ-PROD-78`)

`DELETE /api/projects/:id` (origin, session) calls lib/projects' `deleteProject` with the session's user id as who
deleted it; the project's page asks first ("Delete this project" → "Yes, delete it" / "Keep it"). Afterwards every page,
route and link of the app answers 404 for it, for its creator and anyone else; `/api/media/file` refuses a deleted
project's file even within the link's life; the credits page folds what deleted projects used into one line, "Deleted
projects". `PROJECT_DELETE_REMOVES_CONTENT` (off by default) also removes its content (lib/projects' README).

## The team's page (`REQ-PROD-79`)

Built at `app/vfteam/`, served at `/team/...` to the people named in `TEAM_MEMBERS` ONLY (Supabase user ids and/or sign-in
emails, separated by commas or spaces; empty by default: nobody). The proxy checks the verified session's claims and
rewrites `/team/...` to the built pages for them; for anyone else nothing is rewritten and `/team/...` is an address no
page has, so the answer is Next's own 404 (`tests/req-prod-79.spec.ts` compares it with an unknown address's, byte for
byte but the nonce). Every page and route checks again on the server (`server/team/access.ts`). `POST /api/team/refund`
gives credits back (lib/credits' `refund`, keyed by a token the page makes, so a resend gives once), optionally tied to an
alert about the creator, which is marked dealt with by that person (`alert_resolutions`) in the same transaction; anyone
not on the team gets the same JSON 404 as every unknown API address (`app/api/[...rest]/route.ts`). Every action, viewing
included, is recorded in `team_actions` (who: user id and email; what; about which creator or alert; when; details).
Finding a creator by email uses Supabase Auth's admin API with `SUPABASE_SERVICE_ROLE_KEY` (ids work without it). The
team's code (`server/team/`, `components/team/`, `app/vfteam/`, `app/api/team/`) is imported by no creator route; the
proxy imports only the list check (`server/team/members.ts`).

## Unconfirmed and blocked accounts (`REQ-PROD-38`, `REQ-PROD-79` as amended)

`server/guard.ts` `requireCanWork(creator)` runs on every route that starts, continues, re-makes or buys (`POST
/api/projects`, `/api/projects/:id/send` (idea, answer, notes, resume, remake), `/api/projects/:id/references`,
`/api/payments/checkout`, `/api/payments/change`): 403 with a plain note (`accountBlocked`, or `needsConfirmation` with
`resend: '/auth/resend'`). Reading, stopping, deleting and the portal stay allowed. Confirmation is Supabase Auth's own
`email_confirmed_at` of the session's user (`supabase.auth.getUser()`, the session's own token), recorded once on
`creators.email_confirmed_at` with lib/credits' `noteEmailConfirmed` (which gives the free allowance, `REQ-MON-15`); the
sign-in callback records it too. Every signed-in page shows `components/AccountNote.tsx` (the note, and "Send the link
again"); `/api/me` answers `account: {confirmed, blocked}`.

## Changing plan (`REQ-MON-16`)

The credits page lists the plans (`PLANS`) and, on an active plan, a button per other plan (`POST /api/payments/change
{plan}`: lib/payments' `changePlan`); it shows a waiting downgrade ("It changes to ... on ...") with "Keep <plan>". Without
a plan and with several on sale: one subscribe button per plan (`{kind: 'plan', plan}`).

## The team's page: added for `REQ-PROD-79` as amended

On `/team/creators/:id`: the account (email confirmed, free allowance, blocked or not, the last block or unblock with who
and why) and the block / unblock form (`POST /api/team/block {creatorId, action, reason}`: lib/projects' block, recorded
as `block` / `unblock`); "Mark an alert as dealt with, without a refund" (`POST /api/team/alert {creatorId, alertId,
reason}`: `alert_resolutions` with no refund entry, recorded as `resolve_alert`); the latest 500 log lines of the creator's
projects WITHOUT content (`team_logs.log_lines`, the database's one definition, shared with the agents' door); and per
project a link to `/team/creators/:id/projects/:projectId`: that project's log lines WITH content, what the creator sent
and the conversation's record (recorded as `view_project_detail`). On `/team`: how many accounts received the free
allowance, of how many allowed, and which.

## Tests

`tests/req-prod-38` ... `41`, `73` ... `77`, `tests/req-tech-91`, `92`, `tests/web-fix-surface` (each its own vitest
run; `VF_WEB_DIST_DIR=.next-<name>` builds and serves a folder of its own, `req-tech-91` always `.next-tech91`), on the built app in
Chrome, local Postgres, `tests/helpers/auth-standin.ts` for Supabase Auth, `tests/helpers/stripe-standin.ts` for Stripe,
the worker in `--dry` mode. `tests/web-supabase-remote.spec.ts` runs against the real project with
`SUPABASE_REMOTE_TESTS=1`.
