# Handover: Verifier pass over the two fix commits (99ebcac, fe411a6)

DONE except fork G's mutation result (tmp/fr5-gw/, still running at hand-back; fold it into section 8 of the report).

## Task

Verifier (docs/ORCHESTRATION.md role 3) over commit A `99ebcac` (projects, runner, voice,
screening, studio) and commit B `fe411a6` (gateway, credits, ops), answering
docs/verification/credits-gateway-4-2026-12-04.md and
docs/verification/projects-runner-render-2026-12-04.md. Report:
docs/verification/fix-rounds-2026-12-04.md. New attacks: tests/*-verify5-*.spec.ts.

Rules: no product code changes (lib/, supabase/, tools/); no commit/push/stash/branch; no
npm install; no real Anthropic/ElevenLabs request; do not read .env; do not touch the other
agent's uncommitted files (lib/render, lib/host, worker/, engine/tools/page.mjs,
worker/Dockerfile.gpu*, tests/render-gpu-container.spec.ts).

## Done (with evidence)

1. Read ORCHESTRATION, BUILD-PLAN rules, both reports, REQUIREMENTS 3.1.5/3.1.6/5.2/5.3,
   DECISIONS 69-85, both product diffs in full.
2. Housekeeping: `npx tsc --noEmit` clean (no output) after:
   - tests/render-tool-e2e.spec.ts: only the import line and the charger constructor changed to
     `CreditsCharger` (not run: 30 min of Docker).
   - tests/credits-verify4-money.spec.ts: the screening section rewritten against
     CreditsCharger kind screening (abandoned with measured cost raced 4 ways x5 rounds: one
     `screening` entry; open one raised and counted stale; replay charges once). The view RISK
     rewritten as a plain test (view = balance before the sweep, closed in fe411a6). Whole file
     run: 20/20 after the rewrite (the view test was the only failure before it).
   - tests/projects-verify-screening-money.spec.ts: SC1/SC2 rewritten as plain tests (pass);
     the forged `screening:` run id test rewritten (now an ordinary model call, charged
     `model`). 5/5 pass.

3. Re-judged my share of the earlier failing Verifier tests (all pass after the rewrite):
   - tests/voice-verify-money.spec.ts 12/12 (V1/V1b/V2/V3/V6/V7 closed under the new rule).
   - tests/projects-verify-storage.spec.ts 8/8: P2 rewritten (write_file refuses .ts, non-ASCII
     name, 5003 > 4096 bytes, with the reason; listing = what was answered Wrote); P3 retitled
     closed; the decompression-bomb RISK rewritten (refused before ffmpeg, nothing stored).
   - tests/projects-verify-fence.spec.ts 3/3 (twice): P4 retitled closed; lease-loss RISK
     rewritten: no request after the steal, 2 model charges for 2 requests. The test now drains
     steps an earlier test left in the shared scripted model (order dependence, not a fault).
   - tests/projects-verify-resume.spec.ts 3/3: P1 rewritten (kept final restored, delivered
     without a second render, one live video, kept final's object gone). The record-cut RISK
     passes again (it failed once only because the old P1 test left a step queued).

4. tests/voice-verify5-reconcile.spec.ts (21 tests, 20 pass, 1 FAULT fails):
   - FAULT (low) V5-1: a crash between the reconcile's two writes (voice_billed charged, first
     charge not yet returned) leaves both: 5.8 credits for 2 billed; no alert; no scheduled task
     looks at voice charges. Fix: one transaction, or a sweep for voice_billed:<id> without
     voice_return:<id>.
   - RISK: character-cost believed without bound (19000 for 19 sent: 3800 credits, no alert).
   - RISK: billed < charged and balance = first charge only: overcharge kept, voice_overcharged.
   - RISK: ECONNRESET counts as unknown on every try: 3 charges stand, 3 voice_unconfirmed.
   - Plain: header absent / non-numeric -> estimate stands; "0" -> net 0 (zero entry + return);
     lower header -> exact; outcome table (200, 429->200, 5xx x3, 402, quota, 400, drop->200,
     200 no audio x3, unreadable->500->200); ECONNREFUSED -> returned once; balance edges.

5. tests/projects-verify5-final-and-files.spec.ts (15 tests: 12 pass, 3 FAULT fail):
   - FAULT (medium) P5-1: the kept final's object missing (lost, or the sweep race below) ->
     every later turn fails "the workspace could not be prepared" (ENOENT); the row is never
     dropped (same code version), so the project is stuck; each input still screened/charged.
   - FAULT (low) P5-2: final whose own save point failed is recorded at the next save with THAT
     save's code version (2, rendered from 1) and offered as restoredFinal after the pause.
   - FAULT (low) P5-3: sweepStrays reads projects free, a worker then claims and finishes: the
     sweep deletes its incoming video before the record; the recorded video has no object.
     Nothing schedules sweepStrays yet.
   - Plain: kept final dropped on code change (row+object), not offered; newer final replaces
     older (one live, one object); write_file fuzz 10 seeds x 120 writes (real tool + real
     checkWrite hook + real save): "Wrote" set == saved manifest, count limit 20 reached.
6. Mutation copy tmp/fr5-vp/repo, script tmp/fr5-vp/mutate.py (16 voice, 14 projects/runner
   mutants), log tmp/fr5-vp/mut.log. DONE: voice 14/16 killed; survivors VM9 (abort while
   reading a 200's body no longer thrown: near-equivalent, ends unknown either way), VM13
   (normalized_alignment tried before alignment: no test tells them apart). Projects 9/14
   killed; survivors PM1 (restore's code_version check removed: redundant with the drop at a
   code-changing save), PM2 (restore hash check removed: no test tampers the stored final),
   PM5 (kept final no longer checked against the render tool's reported hash: untested),
   PM8 (extension no longer lower-cased: .JS refused at write AND at save, consistent, so the
   fuzz invariant holds), PM10 (deliver no longer refused after a film write following the
   final: untested in the set run), PM14 (sweep moves even if the target exists: near-equiv).

7. Fork C reported (handover -fork-c.md): C4-1, C4-2, view RISK, "no scheduler" closed; no new
   fault; RISKs: scheduler stalls on a SILENT database (no connect/query timeout), view
   quadratic while a purchase is due (40k voice entries 25.7 s), null purchase months.
   Mutation 22/28 (6 equivalent). REQ-MON-13 stays failing (no price-per-credit setting).
8. Fork R reported (handover -fork-r.md): render-verify-tool-checks 10/10; -blocks 4 FAULT
   (medium: block charges not topped up to ceil(time/block) after a DB stall; low: 35 s
   event-loop jump; low: unpaid while a charge waits); -localgpu FAULT (low) sendBeacon past
   the fence; -orphan FAULT (medium) container survives SIGKILL of the worker; render-tool 24/24;
   render-tool-e2e 3/3 (29 min). REQ-PROD-61 failing, REQ-PROD-71 planned (no named test).

9. Fork S reported: R1, R2, R3, S1-S4 closed; F-REDOS FAULT (low) in runner-verify5-input;
   mutation 24/29. Named req tests run here: req-prod-63..68, req-tech-76, req-prod-64: pass.
10. RTM Status cells set for REQ-PROD-57..71, REQ-MON-12..14, REQ-TECH-69..77 (only the status
   column changed: checked by diff with the last cell stripped). Report written, IN PROGRESS
   only for fork G's mutation count.

## In the middle of

- Spawning forks: G (gateway), C (credits + scheduler), R (render tool tests), S (studio +
  runner + creator-input block). Me: voice, projects (final kept, storage, write_file rule),
  re-judging voice-verify-money and projects-verify-*. Each fork keeps its own handover in
  docs/handover/verify-fix-rounds-fork-<letter>.md.

## Remaining

1. Re-judge failing earlier Verifier tests (voice, projects; forks do theirs).
2. Attack the new code (verify5 tests).
3. Mutation testing on copies under tmp/fr5-*/.
4. RTM Status cells (REQ-PROD-57..71, REQ-MON-12..14, REQ-TECH-69..77).
5. Report docs/verification/fix-rounds-2026-12-04.md.

## Findings not yet in the report

- F-REDOS (candidate, medium/low): lib/projects/creator-text.ts TAG_SHAPED regex is quadratic:
  `'<a' + 'a'.repeat(40000)` takes 1.36 s to escape (20000: 0.36 s); creator text has no length
  bound; runs in the worker (message.ts, recap) on the event loop that renews the lease and, in
  one process, serves the gateway. Needs a test (verify5).
- Voice reconcile: `character-cost` header absurdly large is believed (remainder charged if the
  balance covers it); zero -> chargeUpfront at 0 (check what happens); swap not atomic (crash
  between chargeUpfront(billed) and returnCharge(first) leaves both).
- Restored final recorded with the code version of the SAVE after the render, not the render:
  a write between render_final and the next save point could attach a stale final to new code
  (check whether a save point follows render_final at once).
- sweepStrays races a worker that claims a project after the sweep's project list was read.
- Gateway: two creators at their 128 MiB bound fill the 256 MiB total; everyone else waits 30 s
  then 429 (no retry) -> turn fails; declared Content-Length reserves budget before any byte.
- Worker pool: no timeout for a hung worker.
- Spill key rotation: lines under the old key rejected (raised, not settled).

## Files changed

- docs/handover/verify-fix-rounds.md (this file)
- tests/render-tool-e2e.spec.ts (two lines)
- tests/credits-verify4-money.spec.ts (screening section, view test)
- tests/projects-verify-screening-money.spec.ts (three tests rewritten)
- tests/voice-verify-money.spec.ts (V1, V1b, V2, V3, V6, V7, deadline RISK rewritten/retitled)
- tests/voice-verify5-reconcile.spec.ts (new)
- tests/projects-verify5-final-and-files.spec.ts (new)
- tests/projects-verify-storage.spec.ts, projects-verify-fence.spec.ts, projects-verify-resume.spec.ts

## RTM cells set

- REQ-PROD-57 f, 58 f, 59 p, 60 p, 61 f, 62 p, 63 f, 64 f, 65 p, 66 f, 67 p, 68 f, 69 f, 71 planned;
  MON-12 p, 13 f, 14 p; TECH-69 planned, 70 p, 71 p, 72 p, 73 p, 74 p, 75 f, 76 p, 77 p.

## Traps

- lib/render, lib/host, worker/ have another agent's uncommitted edits; a render test failure
  must be checked against that diff before it is called a fault of the committed code.
- credits-verify4-money has a 600 s timing test; use `-t` to run parts.
