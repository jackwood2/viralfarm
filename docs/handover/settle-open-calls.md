# Handover: settling an open model request automatically (REQ-PROD-58, REQ-TECH-70, REQ-TECH-93)

Role: Implementer (ORCHESTRATION.md role 2). Started 2026-12-05. Branch yesh/overnight-2026-12-04, nothing committed.
Brief: (1) the billing proxy records usage seen so far on an open request's row; a scheduled task settles a request
left open by a dead proxy from that usage, exactly once, with one alert; (2) replay worker-kill-one,
pair-worker-kill+db-restart, gateway-kill-mid-request, worker-all-down x 3 seeds; (3) loose ends: reporter wiring,
voice_attempts migration grants, findings.ts entries, model-slow threshold; (4) apply new migrations to the remote
Supabase project and run the remote tests.
Does NOT touch: lib/projects, lib/runner, lib/voice, lib/render, lib/host, lib/commands, lib/payments, web/, worker/,
engine/, tests/chaos/ (except findings.ts as allowed), tests/req-tech-93.spec.ts, existing migrations other than
20261205140000_voice_attempts.sql, docs/REQUIREMENTS.md, docs/RTM.md, docs/verification/, tests/*-verify*.
Only agent editing the tree.

## Status (updated after every step)
- Step 0: reading done (ORCHESTRATION, BUILD-PLAN rules, REQ rows, decision 72, fix-chaos-findings item 4, chaos
  README/handover, invariants.ts money check, model stand-in, lib/gateway server/meter/types/usage, lib/credits
  charger + credits migration guard, lib/ops scheduler/heartbeat/watch).
- Step 1 built: migration 20261205160000_model_call_seen_usage.sql; lib/gateway (types SeenUsage, Charger.recordUsage,
  options instance/usageRecordEveryMs/Tokens; meter onSeen; server #seen/#seenPace/#seenDone); lib/credits (charger:
  openCall instance, recordUsage, takeRest on late close/abandon, settleOpenModelCalls, raiseOpenModelCalls staleSeconds
  exclusion + plain no-usage reason, settleModelCallByHand refuses a different cost on a partial call; config
  OPEN_MODEL_CALL_SETTLE_MINUTES via settleMinutes()); lib/ops (creditsTasks raise_open_model_calls settles first, judged
  after a stale period of reach; alert sentences model_call_settled_partial, model_call_rest_charged); run-worker
  (heartbeatInstance shared by heartbeat and gateway; MODEL_USAGE_RECORD_SECONDS/TOKENS; reporter); studio (reporter).
  tests/model-call-settle-open.spec.ts: 8 pass.
- Step 3d: MODEL_SLOW_MS placeholder 20000 -> 5000 (run-worker and the gateway default): for a streamed reply the
  headers come with message_start (time to first token), so 20 s was wrong for it. BUT model-slow seed 1 still FAILS
  "told": the 20 s fault met only 3 requests (each 6 s), against about 30 fast ones earlier in the 60 s window the worker
  reports (gw.providerHealth(60_000), not a setting): 3/35 slow is under PROVIDER_SLOW_PERCENT 50. No placeholder value
  short of absurd (under 9 %) makes it pass. Proposal (not built, not a placeholder): count the slow share over the
  requests of the last few seconds, or alert on N consecutive slow requests; or the scenario runs longer than 20 s with
  more work. The scenario's expectation (a slow provider is told) stands; the product's rule is what misses it.
- Step 3a done: reporter wired in run-worker and studio; tests/worker-report-tool.spec.ts (real worker, real mode, model
  stand-in, chaos network guard) passes, and FAILS with the reporter line removed (checked, then restored).
- Step 3b done: voice_attempts migration revokes voice_attempts_id_seq from the API roles (as credits does);
  jobs-verify2-grants 17/17, req-prod-80 10/10.
- READMEs updated: lib/credits, lib/gateway, tools/worker (settings).
- Step 4 prepared: tests/supabase-remote.spec.ts extended (voice_attempts, program_heartbeats team-only; their
  sequence; voice_attempts_private functions; credit_model_calls new columns no column grants; guard not executable).
  Remote compared (scratch script apply.mts: 27 files same hash; 3 pending). Trial of the 3 in ONE transaction:
  public relations 203 -> 214 inside -> 203 after ROLLBACK. NOT YET APPLIED (waiting for the chaos replays in case the
  new migration needs a change). sha256: voice_attempts 5bbba594...dd15, program_heartbeats e88dca6f...a9af4,
  model_call_seen_usage e20416a0...33ff (recompute if edited).
- Step 4 APPLIED (2026-12-05): local grant suites first (ledger-verify-rls 8/8, projects-db 14/14, req-tech-77 15/15,
  jobs-verify2-grants 17/17); the 3 in ONE transaction, one row each in supabase_migrations.schema_migrations with its
  sha256 (above); recheck: 30 files, all same hash. public relations 203 -> 214.
  Undo: drop schema voice_attempts_private cascade; drop table public.voice_attempts, public.program_heartbeats;
  credit_model_calls: drop index alerts_one_partial_model_call_alert; drop constraint credit_model_calls_partial_shape;
  drop columns proxy_instance, seen_usage, seen_at, partial, topup_entry_id, topup_cost_usd_micros; re-create
  credits_private.credit_model_calls_guard from 20261204060000_credits.sql; delete the 3 schema_migrations rows.
  Remote tests (SUPABASE_REMOTE_TESTS=1, CA from DATABASE_CA_FILE): supabase-remote 11/11, req-tech-90 17/17,
  web-supabase-remote 4/4. Afterwards: 45 public tables, but program_heartbeats held 2 rows (web, worker) written by
  web-supabase-remote's processes (its cleanup predates the table): deleted by hand; then every table empty, 0 Auth
  users, 0 disabled triggers, 0 vf_agent roles, 0 storage objects. The test's cleanup should remove its own
  heartbeat rows (not changed: telling them from a real deployed program's needs a marker; owner's call).
- Chaos so far: every money failure is the 'model' moment (worker killed while the stand-in holds the request, before
  any reply byte): seen_usage null, provider_request_id null, call open + model_call_open usageSeen false. Runs whose
  kill came after message_start were settled partial (charged_late) and passed: gateway-kill-mid-request 1, 2;
  worker-kill-one 2. worker-all-down uses only the 'model' moment: it cannot pass under the "no usage, charge nothing"
  rule.
- Step 2 RUNNING: chaos replays (scratchpad runs/replay.sh -> runs/seed{1,2,3}.log; 4 scenarios per seed).
  worker-kill-one seed 1: FAIL money only: the kill came at the 'model' moment (request held by the stand-in BEFORE any
  reply): our proxy saw nothing (seen_usage null), the stand-in then wrote its whole reply and counts it billed
  (1200 input + 60 output Haiku 5.5 = 150 µ$); the call stays open with model_call_open usageSeen false, "NOTHING has
  been charged". By the brief's rule (cannot be known: charge nothing, alert a person).

## Provider quotes relied on (retrieved 2026-12-05; NOT yet in docs/evidence: the Source curator should add them)
- STREAM = https://platform.claude.com/docs/en/build-with-claude/streaming (Event types): "1. `message_start`: contains a
  `Message` object with empty `content`." ... "3. One or more `message_delta` events, indicating top-level changes to the
  final `Message` object." "4. A final `message_stop` event." "The token counts shown in the `usage` field of the
  `message_delta` event are *cumulative*." Example: `"usage": {"input_tokens": 25, "output_tokens": 1}` in message_start;
  `"usage": {"output_tokens": 15}` in message_delta. Another example's message_delta carries input_tokens 10682 against
  message_start's 2679 (a web search: the input side can grow too).
- PAY (docs/evidence/provider-costs.md 1.1): "You're billed only for successful API calls and completed tasks. Failed
  requests aren't charged. Note: If your client disconnects or times out in the middle of a request that was on track
  to succeed, that request is still charged." It does not say how much (what was generated before the cut, or all).
- Consequence: before the end of a reply we see the input side (message_start) and a placeholder output count (1-3);
  the docs promise "one or more" message_delta, in practice the output count usually arrives once, at the end. So the
  figure recorded before a death is usually input side + placeholder output; the gap is the reply's output.

## Design (step 1)
- Migration 20261205160000_model_call_seen_usage.sql: credit_model_calls gains proxy_instance (the worker heartbeat's
  instance holding the call), seen_usage / seen_at (usage seen so far, normalised ReportedUsage), partial (settled from
  seen usage), topup_entry_id / topup_cost_usd_micros (the rest, when the proxy comes back with the full figure). The
  guard allows open->open only for seen_usage/provider_request_id, open->charged_late only with partial, and
  charged_late(partial)->charged_late(partial + top-up) once. Unique index: one model_call_settled_partial alert a call.
- lib/gateway: option `instance`; the meter reports usage as message_start / message_delta pass; the proxy writes it
  (Charger.recordUsage) at once for the input side, then when output grew and MODEL_USAGE_RECORD_SECONDS passed or
  MODEL_USAGE_RECORD_TOKENS more tokens came; one write in flight per call; never awaited by the stream.
- lib/credits settleOpenModelCalls: open longer than OPEN_MODEL_CALL_SETTLE_MINUTES (default: the value of
  OPEN_MODEL_CALL_ALERT_MINUTES), proxy instance's heartbeat stopped or older than HEARTBEAT_STALE_SECONDS (or absent),
  seen usage present -> charged at the price table, charged_late + partial, one alert. Run by the existing
  raise_open_model_calls task, before raising, and only once the task has reached the database for a stale period in a
  row (after an outage every beat is old). raiseOpenModelCalls skips calls due for that settlement; a call with no seen
  usage stays open and is raised with a plain reason.

## Changes made
- supabase/migrations/20261205160000_model_call_seen_usage.sql (new): columns, guard, unique alert index (above).
- supabase/migrations/20261205140000_voice_attempts.sql: revoke on voice_attempts_id_seq (step 3b).
- lib/gateway: types.ts (SeenUsage, Charger.recordUsage, openCall instance, options instance / usageRecordEveryMs /
  usageRecordEveryTokens; providerSlowMs default 5000), meter.ts (SeenListener), server.ts (#seen, #seenPace, #seenDone;
  openCall with instance), index.ts, README.md.
- lib/credits: charger.ts (recordUsage, takeRest, settleOpenModelCalls, PROXY_GONE, seenUsageOf; raiseOpenModelCalls
  staleSeconds + plain no-usage reason; closeCall/abandonCall rest; settleModelCallByHand on partial), config.ts
  (OPEN_MODEL_CALL_SETTLE_MINUTES, settleMinutes), index.ts, README.md.
- lib/ops: scheduler.ts (raise_open_model_calls: settle first, judged after a stale period of reach; heartbeatStaleSeconds
  option), alerts.ts (sentences model_call_settled_partial, model_call_rest_charged; model_call_open reworded).
- tools/worker/run-worker.ts (heartbeatInstance shared, readUsageRecording, MODEL_SLOW_MS 5000, reporter),
  tools/worker/README.md; tools/studio/server.ts (reporter).
- tests: model-call-settle-open.spec.ts (new, 8), worker-report-tool.spec.ts (new, 1), supabase-remote.spec.ts (extended).

## Settings added (every default a placeholder)
- OPEN_MODEL_CALL_SETTLE_MINUTES (lib/credits; unset: = OPEN_MODEL_CALL_ALERT_MINUTES, default 90).
- MODEL_USAGE_RECORD_SECONDS 5, MODEL_USAGE_RECORD_TOKENS 1000 (tools/worker; gateway usageRecordEveryMs/Tokens).
- MODEL_SLOW_MS placeholder changed 20000 -> 5000.
- The death of a proxy is judged with HEARTBEAT_STALE_SECONDS (existing, 20).

## Decisions no requirement settles (for Yesh)
1. A call whose proxy died before message_start reached it: nothing charged, a person alerted (the brief's rule). The
   provider likely bills it ("still charged"), so this is ViralFarm's cost unless a person settles it, and the console
   cannot tie a cost to one request (provider-costs.md 1.3). Possible rule: charge the previous call of the same run's
   prompt at the cache-read price as a floor (not provable as a lower bound: context-clearing edits can shrink a prompt).
2. A live proxy that CUTS a call (provider dropped, stall limit, close grace passed) still abandons it with nothing
   charged even when usage was seen; for our own cut (close past grace) the provider likely bills it. Not changed.
3. When the proxy comes back with the full figure after a partial settlement, the rest is charged automatically
   (a second entry), with an alert. Chosen so nothing billed is absorbed; a refund is the team's.
4. A proxy with no heartbeat row at all counts as gone (rows are deleted a day after the last beat).
5. Settle age defaults to the alert age, so one alert per call; the death itself is judged from the heartbeat.
6. MODEL_SLOW_MS 5 s (time to first token for streamed replies).

## Scenario results
Batch 1 (scratchpad runs/seed{1,2,3}.log), the four scenarios x seeds 1, 2, 3, working tree with all changes above:
| scenario | seed 1 | seed 2 | seed 3 |
|---|---|---|---|
| worker-kill-one | FAIL money | PASS | FAIL money |
| pair-worker-kill+db-restart | FAIL money | FAIL money | FAIL money |
| gateway-kill-mid-request | PASS | PASS | PASS |
| worker-all-down | FAIL money | FAIL money | FAIL money |
Every violation is the same: the kill at the 'model' moment (request held by the stand-in, no reply byte yet); the proxy
saw nothing, the stand-in then wrote its whole reply and counts it billed: 1200 input + 60 output Haiku 5.5 tokens =
150 µ$ ($0.00015) per run left uncharged, its call open with model_call_open (usageSeen false, "NOTHING has been
charged"). worker-all-down uses only that moment. Where the kill came after message_start the call was settled from
partial usage: e.g. worker-all-down 2, worker-kill-one 3: stand-in billed 1200 in + 60 out = 150 µ$; charged 1200 in +
1 out = 121 µ$ (rounded up); gap 59 output tokens = 29.5 µ$, as the alert says. gateway-kill-mid-request (hang
mid-stream): stand-in "maybe" billed 1200 in; charged 121 µ$ (input + message_start's placeholder output token).
Other checks (work, leftovers, isolation, told, afterwards): all passed in all 12 runs.
Batch 2 (runs/b2-seed*.log), seeds 1, 2, 3 each: PASS x3: db-restart, db-drop, db-unreachable, model-error,
model-overloaded, scheduler-kill, web-kill, model-hang-one-creator. model-slow FAIL x3 ("told" only; see step 3d).
tests/chaos/findings.ts: REMOVED the entries of db-restart, db-drop, db-unreachable, model-hang-one-creator, web-kill,
model-error, model-overloaded, scheduler-kill (batch 2, seeds 1-3) and gateway-kill-mid-request (batch 1, seeds 1-3).
Nothing else changed in it.

## Final checks (2026-12-05)
- npm run typecheck: clean. node tools/check-rtm.js: "All 192 live requirements have an RTM row."
- Quick set (runs/quick-final.log): 3 of 4 runs passed; worker-kill-one seed 1 FAIL money only (the no-usage case);
  db-restart, deploy, store-fail PASS; "nothing the suite started is left running" PASS.
- Cleanup: /tmp/vfchaos-* removed, no CHAOS process, no vfchaos container, no leftover test database or role; the
  remote project clean (above).

## Not done
- A request whose proxy died before message_start reached it is charged nothing (an alert for a person): worker-kill-one
  (2 of 3 seeds), pair-worker-kill+db-restart (3 of 3), worker-all-down (3 of 3) still fail money on it; 150 µ$ a run.
- model-slow still not told (the alert rule, not the threshold); proposal above.
- The evidence quotes of the streaming page are in this file only: a Source curator should add them to docs/evidence.
- RTM rows for the new tests (model-call-settle-open, worker-report-tool, worker-screening-listener): not mine to add.
- Stale verify files: worker-verify7-entry (403 vs the new 401/404; SIGTERM RISK), ops-verify5/7 task counts.
- web-supabase-remote's cleanup leaves program_heartbeats rows on the remote (removed by hand this time).

## Status: DONE (report sent)

## Extra item from the Orchestrator (mid-task): the screening listener faces the internet
SCREENING_HOST (default 127.0.0.1; 0.0.0.0 or ::) for the screening listener only; the gateway stays on 127.0.0.1
(test it is unreachable on a non-loopback address with SCREENING_HOST=0.0.0.0); bearer check first, constant time, 401
without reading the body; body bound (setting); per-source and global requests-per-minute limits (429); GET /health
says only ok / not ok; any other path 404; request and header timeouts; no request content in logs; README. Tests first.
Status: DONE. tools/worker/run-worker.ts readScreeningListener + screeningServer rewritten (order: path 404, per-source
rate 429, /health {ok}, bearer sha256 + timingSafeEqual 401 with Connection: close and the body unread, global rate 429,
ready 503, declared length 413, bounded read 413; headersTimeout/requestTimeout at creation, checked every second;
errors logged by kind only). Settings SCREENING_HOST 127.0.0.1, SCREENING_MAX_BODY_BYTES 64 MiB,
SCREENING_RATE_PER_SOURCE_PER_MINUTE 120, SCREENING_RATE_PER_MINUTE 600, SCREENING_HEADERS_TIMEOUT_MS 10000,
SCREENING_REQUEST_TIMEOUT_MS 120000 (placeholders). tests/worker-screening-listener.spec.ts 9/9 (failed before the code:
readScreeningListener missing); README section. Worker files: worker-fix-entry 6/6, worker-report-tool 1/1,
worker-concurrency 3/3, worker-disk-sweep 3/3, worker-proxy-grace 3/3, screening-gateway 11/11, db-outage 6/6;
worker-verify7-entry 3/5: its screening case expects 403 for every refusal (the new spec says 401 / 404: the Verifier's
file is stale, not mine to edit) and its SIGTERM RISK case was failing before (stop grace 20 s).
