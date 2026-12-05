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
| One pool that runs `set role service_role` on every connection | `server/db.ts` |
| Projects, the conversation, the video, credits and paying | `app/(app)/*`, `app/api/*`, `components/*`, `server/views.ts` |
| Stripe's notices, raw body to lib/payments' receiver | `app/api/stripe/webhook/route.ts` |

The work is done by a separate process, `tools/worker/run-worker.ts` (the project worker, the screening service the
app calls, stop requests, carrying on after credits arrive).

## Run it on this machine

    npm --prefix web install          # once
    npm --prefix web run build
    node web/scripts/run.mjs worker --dry   # or without --dry: REAL model and voice, charged to creators' credits
    node web/scripts/run.mjs web            # http://localhost:3000

`web/scripts/run.mjs` gives each process only the settings it needs, from `web/local.settings.env` (test values) and
the root `.env`. Names: `web/.env.example`.

## Shims and seams (until the back end has them)

- **Stop** (`app/api/projects/[id]/stop`): `pg_notify('viralfarm_stop', projectId)`; the worker's `StoppableRunner`
  aborts the turn and records "You stopped the work" (a failed turn, not ours).
- **The agent's step** (`server/step.ts`): the name of the last tool in the conversation's record since the turn began,
  shown as a fixed label.
- **The signed link** (`server/media-link.ts`): an HMAC link on this app, for the creator signed in, valid
  `MEDIA_LINK_SECONDS`; to be replaced by lib/projects' `videoLink` / `referenceLink`.
- **The store** (`server/store.ts`): lib/projects' local-folder store until its Supabase Storage store is committed.
- **Making an earlier version again**: sent to the agent as a message; lib/projects has no operation for it.

## Tests

`tests/req-prod-38` ... `41`, `73` ... `77`, `tests/req-tech-91`, `92` (each its own vitest run), on the built app in
Chrome, local Postgres, `tests/helpers/auth-standin.ts` for Supabase Auth, `tests/helpers/stripe-standin.ts` for Stripe,
the worker in `--dry` mode. `tests/web-supabase-remote.spec.ts` runs against the real project with
`SUPABASE_REMOTE_TESTS=1`.
