# Handover: fix round for the fourth credits/gateway Verifier report (G4-1, G4-2 and the small risks)

## The task

Implementer (`docs/ORCHESTRATION.md`, role 2) on `yesh/overnight-2026-12-04`, answering
`docs/verification/credits-gateway-4-2026-12-04.md`. Fix, without editing the Verifier's tests:

- G4-1: bound request-body bytes being received, per connection, per creator, in total; refuse before reading more;
  no body buffered for a request without a valid credential.
- G4-2: large bodies must not hold the event loop (another creator's stream: no gap above a stated bound while 8
  maximum-size bodies arrive).
- Risks: `clientStallMs` firing while the provider streams; keyed checksum per spill line + owner-only file; the
  `credit_balances` view excluding expired purchases at read time; README "Known limits" for the double charge of a
  dropped client; `tools/ops/run-scheduler.ts` (a scheduler process), tested as a child process.

Not mine: C4-1, C4-2 (lib/screening; another Implementer). Allowed: lib/gateway, lib/credits, lib/ops (additive),
tools/ops (new), the credits migration in place, tests/helpers/credits-db.ts and gateway.ts (additive), the
Implementer test files. No commit, no Docker job containers, no render tests, no .env.

## Done (with evidence)

- G4-1 and G4-2 in lib/gateway: `tests/gateway-verify4-requests.spec.ts` 8/8 pass (both FAULT tests), unedited.
  Design: bodies take bytes from a per-creator (128 MiB) and total (256 MiB) budget BEFORE being read (declared
  length taken up front; chunked per chunk); without room the request stays paused (TCP backpressure) up to
  `requestBodyWaitMs` (30 s) then 429 + x-should-retry:false + Connection: close; > maxRequestBytes (kept 64 MiB) 413
  before reading; body deadline 120 s -> 408. Bodies >= 1 MiB are checked in worker threads (body-pool.ts,
  body-worker.mjs) running the same `checkBody` (body-check.mjs) the main thread runs on small bodies.
  `unpriceableRequest` now always runs on `projectForCheck(parsed)` (so every refusal test exercises the projection).
- clientStallMs: `#hold` measures progress as `socket.bytesWritten - socket.writableLength` (bytes handed to kernel).
- Spill: optional `spillKey` (>= 32 chars): HMAC-SHA256 per line (`mac`), bad/missing -> not settled, appended to
  `<spill>.rejected`, logged `spill.rejected`, `Charger.raise?.({kind:'gateway_spill_rejected'})`; file chmod 600 on
  every append. Without a key, unchanged (Verifier RISK tests on spill lines still apply).

- Regression: all 13 gateway files + req-tech-69/70/72/73 pass, except the Verifier's RISK test
  `gateway-verify4-money` "clientStallMs does not fire while the provider is still streaming" (records the old
  behaviour; fails by design now).
- Implementer tests added and passing: req-tech-70 "(G4-1)" describe (4 tests); req-tech-72 "(G4-2)" describe (8 max
  bodies: victim gap 25-33 ms, loop lag 17-20 ms, bound 100 ms; stall fires while provider streams); req-prod-58
  "spill lines trusted as written" (spillKey). CreditsCharger.raise() (alerts row kind gateway_spill_rejected).

- credit_balances view: migration (in place) adds schema `credits_read` with `purchase_expires_at(created_at,
  months)` (the ONE expiry definition: insert trigger, view and buckets.ts `purchaseExpiresAtSql` all call it) and
  `due_unexpired(creator, at)` (PL/pgSQL port of buckets.ts derive(), SECURITY INVOKER); the view subtracts it at
  now(). `authenticated` got column select on `expires_entry_id, expires_after_months` and usage/execute on
  credits_read (credits_private untouched: req-tech-77 asserts it closed). Tests: req-mon-14 new describe (authenticated
  reader sees 10 credits with a 400-day-old 100-credit lot, before and after the sweep; 40 random histories: view ==
  balance() before/after sweep). 26/26 pass. req-tech-77 still passes.
- tools/ops/run-scheduler.ts: opsTasks + creditsTasks, pool sized poolNeeded, one JSON line per task result,
  SIGTERM/SIGINT -> abort, finish runs, exit 0 (grace SCHEDULER_STOP_GRACE_MS 30 s, then exit 1). Test in
  req-prod-58 (two child copies, every task ok, pending charge taken once, both exit 0). Passes.
- Early refusals (400 target, 503 closing, 401, 404, 405) no longer `req.resume()` the body: Connection: close,
  body unread (req-tech-70 G4-1 test asserts the 401 socket closes).
- READMEs: lib/gateway (Request bodies section, Known limits double charge, spillKey/owner-only, clientStallMs),
  lib/credits (view, one definition, raise, run-scheduler).

## In the middle of

- Nothing: final run 31 files, 4 failures, all expected (2 Verifier RISK tests that record the old behaviour; C4-1, C4-2 not mine).

## Remaining

- docs/DEPLOYMENT.md (not mine) still says the scheduler runs opsTasks only: point it at tools/ops/run-scheduler.ts.

## Files changed

- this file; lib/credits/{charger.ts (raise), buckets.ts (purchaseExpiresAtSql calls the SQL function), README.md};
  supabase/migrations/20261204060000_credits.sql (credits_read schema, view); tools/ops/run-scheduler.ts (new);
  tests/req-mon-14 (added describe); lib/gateway/README.md; tests/req-tech-70, req-tech-72, req-prod-58 (added tests);
  lib/gateway/{server.ts, types.ts, index.ts, json.ts} edited; new lib/gateway/{body-check.mjs,
  body-check.d.mts, body-worker.mjs, body-pool.ts}

## Traps

- The Verifier's G4-2 test sends 8 bodies of 62 MiB from ONE creator at once and requires every one to be answered
  200 or 502: so the per-request limit must stay at least 62 MiB, and the per-creator bound must make bodies WAIT
  (backpressure), not refuse them at once. G4-1 sends 24 bodies of ~64 MiB, each held one byte short, from one
  creator: resident memory must rise less than 512 MiB.
