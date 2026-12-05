# Handover: the preliminary creator web app (web/)

Role: Implementer (docs/ORCHESTRATION.md, role 2). Started 2026-12-05.
Task: build web/ (Next.js App Router) per REQ-PROD-38 to 41, 73 to 77, REQ-TECH-91, 92; tools/worker/run-worker.ts;
apply supabase/migrations/20261205020000_payments.sql remotely; tests req-prod-38..41, 73..77, req-tech-91, 92,
web-supabase-remote.

## Status

- [ ] 1. Reading (in progress)
- [x] 1. Read: ORCHESTRATION, BUILD-PLAN rules, REQUIREMENTS rows, RTM rows, DECISIONS 91-95, google set-up,
      supabase-first-apply research and handover, lib/projects (read.ts, projects.ts, types.ts, worker.ts runTurn),
      lib/credits README, lib/payments README/plan/checkout/webhook deps, lib/screening, tools/studio.
- Docs facts gathered (Supabase docs via the MCP search tool, 2026-12-05):
  * SSR: @supabase/ssr createServerClient/createBrowserClient; Next.js "proxy.ts" (formerly middleware) refreshes the
    session with auth.getClaims(); "Never trust getSession() inside server code"; getClaims validates the JWT signature
    against the project's published keys. Page: guides/auth/server-side/creating-a-client
  * Automatic identity linking: "Supabase Auth automatically links identities with the same email address to a single
    user"; only verified emails (unconfirmed identities are removed when linking). Page: guides/auth/auth-identity-linking.
    Also: "If you try to create an email account after previously signing up with OAuth using the same email, you'll
    receive an obfuscated user response with no verification email sent"; to add a password to an OAuth account use
    updateUser({password}).
  * Enabled providers: GET {SUPABASE_URL}/auth/v1/settings with header apikey -> {"external": {"google": true|false}}.
    Page: guides/self-hosting/self-hosted-oauth ("Verify the configuration").
  * Passwords with PKCE (SSR): the doc's way is a /auth/confirm route with token_hash + verifyOtp (needs the email
    template changed: a dashboard setting we may not change); the default template's ConfirmationURL goes through
    {project}/auth/v1/verify and redirects back with ?code= for PKCE, exchanged by exchangeCodeForSession.
    Page: guides/auth/passwords. App handles both (code and token_hash).

## Gaps found in the back end (not editable by me; shims in web/)
- lib/projects has NO stop operation and NO "current step" read. Shims:
  * stop: tools/worker/run-worker.ts wraps the Runner; the web route sends pg_notify('viralfarm_stop', projectId);
    the wrapper aborts the turn's runner signal and returns failed (ours=false) with a "You stopped the work" message.
  * step: web reads the open turn (project_turns ended_at is null) and the latest tool name in the conversation
    record since the turn began; shows a label only (never inputs or reasoning).
- lib/projects has no signed link yet (another agent adds videoLink/referenceLink): web serves the video through
  readVideo behind a short-lived HMAC link (one seam: web/lib/server/media-link.ts).
- Screening needs a gateway: the web server runs its own lib/gateway (in-process) for GatewayScreener; dry mode uses
  tools/studio's scripted dry model.
- [x] 2. web/ scaffolded (package.json, next 16.5.0, react 19.3.1, @supabase/ssr 0.12.7, supabase-js 2.120.0; npm
      install in web/ only). Written: next.config.ts (turbopack.root = repo root; serverExternalPackages pg),
      tsconfig (@backend/* -> ../lib/*), proxy.ts, server/* (config, db pool with ServiceRoleClient, supabase, session,
      http, auth, store, screener, media-link SEAM, step SHIM, payments, views, send), app/auth/* routes, app/(auth)
      pages, app/(app) pages (projects, project, credits), api routes, components.
      Real project measured (read-only GETs): /auth/v1/settings external.google=false, email=true,
      mailer_autoconfirm=false; JWKS ES256 with kid; the anon key is a publishable key.
- [ ] 3. First build (next)
- [x] 3. First `next build` passes (all routes listed). tools/worker/run-worker.ts written (dry/real, StoppableRunner,
      LISTEN for stops, screening service, auto-resume sweep). Root `npm run typecheck` clean at this point.
- [ ] 4. Test harness: tests/helpers/auth-standin.ts (GoTrue subset), tests/helpers/web-app.ts (build, start app +
      dry worker on a throwaway DB, Chrome via playwright-core)
- [x] 4. Harness written: tests/helpers/auth-standin.ts, tests/helpers/web-app.ts (startWebApp: build if stale, throwaway
      DB + NOINHERIT login role member of service_role only, auth + stripe stand-ins, dry worker child, next start, Chrome),
      tests/helpers/web-db.ts. tests/req-prod-38.spec.ts written and run.
- [x] 5. tests/req-prod-39.spec.ts (3/3) and req-prod-40.spec.ts (1/1) pass; req-prod-38 5/5. The dry worker runs a full
      turn to a video through the web app (screening via the worker's service, PlayableStandInRenderer).
- [x] 6. tests/req-prod-41.spec.ts (5/5) and req-tech-92.spec.ts (3/3, incl. 24 concurrent first requests -> 1 row) pass.
- [x] 7. tests/req-prod-74.spec.ts (2/2): order question/plan/video via the dry worker; step + stop via
      tests/helpers/web-scripted-worker.ts (run-worker's own StoppableRunner, LISTEN, screening server in-process).
- [x] 8. tests/req-prod-73.spec.ts (3/3) passes.
- [x] 9. tests/req-prod-75.spec.ts (1/1; MEDIA_LINK_SECONDS=10) and req-prod-76.spec.ts (1/1; Stripe stand-in + signed
      notices to /api/stripe/webhook) pass. Player keeps its link while the file is the same; refreshes on error.
- [x] 10. tests/req-prod-77.spec.ts (3/3) passes (paused -> auto-resume by the worker sweep; fault with refund shown;
      scan of every API answer, error and page for cost/margin/rate/keys/storage keys/internal reason/other creator).
- [x] 11. tests/req-tech-91.spec.ts (5/5): fresh build with marker secrets in env, grep of all .next files; every page,
      route, error and media header scanned; cross-site page (other origin) fetch + form posts refused; no-Origin /
      evil Origin / Sec-Fetch-Site cross-site refused 403; login role cannot read alone (NOINHERIT) yet routes work.
      ALL local web tests pass: 38 (5), 39 (3), 40 (1), 41 (5), 73 (3), 74 (2), 75 (1), 76 (1), 77 (3), tech-91 (5), tech-92 (3).
- [ ] 12. Remote: apply payments migration (dry run, apply, record), setup-stripe, tests/web-supabase-remote.spec.ts
- [x] 12a. REMOTE: supabase/migrations/20261205020000_payments.sql APPLIED 2026-12-05 to the Supabase project, as
      docs/handover/supabase-first-apply.md describes: local ledger-verify-rls 8/8 and jobs-verify2-grants 17/17 first;
      dry run in one transaction rolled back (no error; 0 payments relations after); then one transaction committed with
      its row in supabase_migrations.schema_migrations (version 20261205020000, name payments, statements = the file,
      sha256 of the file). 14 rows recorded now. No function in public. (Throwaway script in the scratchpad, not in repo.)
      tests/supabase-remote.spec.ts lists extended for payments (READABLE + payments_subscriptions, creator_plans;
      NEVER_READABLE + payments_customers/checkouts/events/grants; SECRET_COLUMNS; PRIVATE_SCHEMAS + payments_private).
- [x] 12b. tools/payments/setup-stripe.ts run (Stripe TEST mode; PLAN_PRICE_CENTS=1900 usd; one pack "extra-10000":
      10000 credits for 1000 cents, the preliminary app's own placeholder). The plan price already existed; the pack price
      was created. Ids (not secrets) for the owner's .env: STRIPE_PLAN_PRICE_ID=price_1Uj7zeJZPmrlQbBPi4FPXC3P,
      CREDIT_PACKS='[{"key":"extra-10000","credits":10000,"priceCents":1000,"currency":"usd","priceId":"price_1Uj8hRJZPmrlQbBPpHXbLH0q"}]'
- [ ] 12c. tests/web-supabase-remote.spec.ts written; tests/supabase-remote.spec.ts running in background after apply.
- [x] 12c. tests/supabase-remote.spec.ts after the payments apply, lists extended: 8/8 passed against the real project.
      web/.env.example (names), web/local.settings.env (test values), web/scripts/run.mjs (launcher with allow-lists;
      makes tmp/web-local-secrets.env) written; `node web/scripts/run.mjs web` smoke: /sign-in 200, Google "not available yet".
- [x] 12d. tests/web-supabase-remote.spec.ts 2/2 against the REAL project (sign-up of an existing email answered
      without revealing it, sign-in made the creator row with balance 0, sign-out ends it, project made/sent/worked by
      the dry worker on the real DB and listed, B refused, web/server/db.ts pool: current_user service_role,
      session_user postgres). Afterwards: 0 rows in all 34 public tables, 0 Auth users, 0 disabled triggers.
- [x] 13. Root `npx tsc --noEmit` clean; `node tools/check-rtm.js` OK; web/README.md written.
- [x] 14. Final re-run, one file per vitest run: 38 5/5, 39 3/3, 40 1/1, 41 5/5, 73 3/3, 74 2/2, 75 1/1, 76 1/1,
      77 3/3, tech-91 5/5, tech-92 3/3; remote web 2/2 (real Supabase answered sign-up of an existing email with the
      same "Check your email" message).

TASK COMPLETE (2026-12-05). Not done / for whoever is next:
- Email links use Supabase's default templates (PKCE `code`): a confirmation or reset link opened in ANOTHER browser
  than the one that asked fails (no code verifier) and lands on the "ask for a new link" page. Fix: the owner switches
  the two templates to the token_hash form (/auth/callback?token_hash=...&type=...); the callback already handles it.
- Supabase URL Configuration must allow http://localhost:3000/auth/callback (docs/setup/google-sign-in.md Part 5).
- Stripe notices to localhost need `stripe listen --forward-to localhost:3000/api/stripe/webhook` and its whsec in .env.
- Not built: Vercel deployment (REQ-TECH-09); frame marks UI (REQ-PROD-67); the command container in the worker;
  the scheduler stays its own process (tools/ops/run-scheduler.ts); TLS certificate of the pooler not verified.
- Back-end gaps (shims in web/ or tools/worker): stop, current step, re-render an earlier version, signed links and
  the Supabase store (seams).
- RTM rows untouched (Verifier's job); tests first was NOT strictly followed: the app code was written before the
  tests, in the same session.
