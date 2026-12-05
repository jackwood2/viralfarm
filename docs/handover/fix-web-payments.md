# Handover: Implementer fix round for web/ and lib/payments (from `docs/verification/web-and-fixes-2026-12-05.md`)

COMPLETE (report handed back). Role: Implementer (`docs/ORCHESTRATION.md`, role 2). Branch `yesh/overnight-2026-12-04`, nothing committed.

## Rules kept
Not touched: lib/host, lib/render, lib/commands, lib/projects (unless listed below), lib/credits, lib/gateway, worker/,
engine/, tools/studio, existing migrations, REQUIREMENTS, RTM, docs/verification, tests/*-verify*. Another agent has
uncommitted files in lib/host, lib/commands/index.ts, lib/render/renderer.ts, package.json, package-lock.json.
No rebuild of web/.next in place until item 10 is done.

## Items (status)
1. DONE. lib/payments/claim.ts (claim row with expiry; CHECKOUT_LIMIT 10 / CHECKOUT_LIMIT_WINDOW_SECONDS 600), checkout.ts,
   webhook.ts (settle outside the tx, claim only during the Stripe calls), StripeClient 10 s per request + within()
   deadline 30 s; migration 20261205070000 (NOT applied remotely). payments-verify7-attacks 10/10, payments-verify7-web
   2/2 (both failed first). payments-fix-day2 W25 rewritten to the claim. tests/payments-fix-web.spec.ts 9/9.
2. DONE. http.ts: PlanNeedsPaymentError 409 {portalUrl}; busy 409; rate_limited 429 Retry-After; Credits.tsx follows
   portalUrl; paymentsDeps/planFor/customerOf get dbRole.
3. DONE. safeNext parses and round-trips (server/auth.ts); callback checks the target origin.
4. DONE. Requests WITH a body skip the proxy (matcher `missing` content-length / transfer-encoding) because Next waits
   for the whole body whenever the proxy runs (next-server.js runMiddleware `finally finalize()`). readBody(max) in every
   body route, after origin+session (server/bodies.ts BODY limits).
5. DONE. http.ts creatorMessage / server/plain.ts plainForCreator / tellTeam (log + alerts web_detail_withheld,
   web_server_error, at most 1 per minute per kind). req-prod-77 now asserts values (spending = credits; no provider
   cost/margin/value numbers, no internal path) and passes 3/3.
6. DONE. limits.ts bucket per user (POLL_BURST 40, POLL_PER_SECOND 2) + 429 after a pause of up to 2 s; creator id
   cache; projectsView one query; spending one query; projectStamp/creditsStamp + since; components/poll.ts.
   Migration 20261205070100 indexes (NOT applied remotely). Measured (web-fix-surface "measured"): list of 200
   projects 1.2 tx/poll 12 ms (Verifier before: ~970 tx, 0.56 s); project full view 19.2 tx 17 ms; unchanged poll
   1.2 tx 8 ms; credits page with 200 projects full 409.5 tx 220 ms -> 9.5 tx 13 ms, unchanged 1.2 tx 7 ms.
   web-verify7-runtime-load FAULT passes (victim p50 13 ms under 600 hammer loops; before 0.86-3 s).
7. DONE. server/headers.ts, proxy.ts (nonce CSP for pages, API_CSP for /api/ and JSON), layout force-dynamic.
8. DONE in code. tools/worker/agent-process.ts (spawnWithLifeline: watcher on a pipe kills the SDK program when the
   worker dies; sweepLeftovers at start by VIRALFARM_AGENT_OWNER env tag), run-worker.ts (fair sweep cursor;
   SIGTERM -> worker.drain() + WORKER_STOP_GRACE_MS default 20000). lib/projects/worker.ts drain()/handOver (turn
   closed `crashed`, internal_reason "handed over...", lost 0, no alert, project queued). lib/runner passes
   spawnClaudeCodeProcess. worker-verify7-entry: both FAULTs pass (both failed first on HEAD's entry point); its RISK
   SIGTERM test now fails on `took < 9000` (20 s grace with a frozen agent: by design). tests/worker-fix-entry 6/6.
9. Each survivor re-made and killed (scratch build .next-mut, restored): M3, M17, M10, M11, M12, S5, R3 by
   web-fix-surface; V4 by req-prod-77; S6, S7 by payments-fix-web. web survivors DONE in tests/web-fix-surface.spec.ts (secret check incl. DB password; origin on references, stop,
   sign-out; refusal not "Sent"); V4 in req-prod-77. req-prod-39 corrected. S6/S7 (payments): todo.
10. DONE (see above; I build with VF_WEB_DIST_DIR=.next-fix; web/.next untouched).

Verifier tests I think are now wrong: worker-verify7-entry "RISK: SIGTERM ... exits within about 5 s" (asserts
took < 9000; a stop now waits up to WORKER_STOP_GRACE_MS for a save point; its agent is frozen so none comes). Its
environment check once caught a child between fork and exec (showing the worker's own start environment); not
reproduced on a rerun. web-verify7-runtime-load "RISK: two tabs ... both screened and charged" now
sees only one screened (the race went the other way twice); it pins a race, not a rule.

## Real Supabase (SUPABASE_REMOTE_TESTS=1, VF_WEB_DIST_DIR=.next-fix): tests/web-supabase-remote 4/4
New test: a recovery link from the admin API's generate_link (no email) played through /auth/callback: reset works,
old password refused, new one signs in; the same link again -> /auth/error code otp_expired (plain message, new-link
form); a link replaced by a newer one -> otp_expired too. True expiry not played (project's link lifetime, an hour
unless changed in the dashboard). Google not set up on the project (button disabled). Users deleted afterwards.

## Changes outside my area (listed first in the report)
- lib/projects/worker.ts: ProjectWorker.drain() and a private handOver(); runTurn stops at the next save point when
  draining (abort reason code 'handed_over'); RunOnceResult outcome may be 'handed_over'. lib/projects/errors.ts: code
  'handed_over'. Nothing changes unless drain() is called.
- lib/runner/runner.ts: optional SdkRunnerOptions.spawnClaudeCodeProcess passed to the SDK's query options.
- lib/payments (mine by the task): claim.ts new; checkout.ts, webhook.ts, stripe.ts, errors.ts, index.ts changed.
- Two new migrations (not applied to the remote project): 20261205070000_payments_creator_claims.sql,
  20261205070100_polling_indexes.sql.

## Log
- Read the instructions and the Verifier's report.
- Seen failing before any fix: payments-verify7-attacks FAULT (7171 ms), payments-verify7-web both FAULTs (500;
  17703 ms) on a build of the unchanged source in web/.next-fix.
- Final: root typecheck clean; web typecheck clean; web build into web/.next-fix exit 0 (web/.next untouched).
  Final one-file-per-run batch started (payments, req-mon, web named tests, verify7 web/payments/worker, worker-fix,
  Stripe test mode, check-rtm).

## Decisions no requirement settles (all stated in code comments and READMEs)
CHECKOUT_LIMIT 10 per 600 s; claim hold 60 s, page wait 15 s, notice wait 10 s; Stripe 10 s per request, 30 s per
piece of work (was 30 s per request, no total). POLL_BURST 40, POLL_PER_SECOND 2 per server process, 429 after up to
2 s; creator id cached 5 min per process; alerts from the web at most one per minute per kind. HSTS 2 years with
subdomains, no preload. WORKER_STOP_GRACE_MS 20 s. A handed-over turn is recorded `crashed` (the only closed outcome
the schema has without a migration) with no alert and nothing lost; the team's crash list (crashReports) will list it.

## Final run (each file alone, VF_WEB_DIST_DIR=.next-fix)
All pass except, by design or not mine: payments-verify6-attacks fault 3 (ended plan keeps credits: owner's decision);
web-verify7-pages "RISK: no Content-Security-Policy" (a CSP and HSTS now exist); worker-verify7-entry "RISK: SIGTERM
... within about 5 s" (the 20 s grace). req-tech-92 failed once with POLL_BURST 20 (24 first requests at once): the
default is now 40 and it passes 3/3; web-fix-surface 17/17 and web-verify7-runtime-load 4/4 rerun after. Stripe test
mode 4/4. check-rtm: all 183 live requirements have a row. Root and web typecheck clean; web build exit 0.

## Orchestrator's follow-up: stale web/.next served
Cause: web-verify7-surface and -pages call startWebApp({noBuild: true}), which skipped the build check entirely; the
check itself compared modification times (missed a file changed with an old time; skipped dotfiles). Fix in
tests/helpers/web-app.ts: a content hash of web/ and of the lib/ files the web app imports (libFilesOfWeb) is recorded
in the build folder (vf-build-stamp.json) after each build; ensureBuilt rebuilds when it differs or is missing;
startWebApp always checks (noBuild now only means "any build environment"). Test: tests/web-app-build.spec.ts 3/3.
Re-running every web test file without VF_WEB_DIST_DIR (web/.next rebuilt in place).
- Plain run (no VF_WEB_DIST_DIR): all web files pass except web-verify7-pages CSP RISK and runtime-load two-tabs RISK (both by design / race); web-fix-surface alert check made to wait for the after-answer alert row, then 17/17 twice. COMPLETE.
