# Handover: fork S of the fix-rounds Verifier pass (runner + studio)

DONE (final report given as plain text at the end of the run).

Scope: lib/runner (cwd, fsError scrub, creator-input block, instructions, recap fence, R1, lease-loss
credential end) and tools/studio, as changed by 99ebcac. Tests: tests/runner-verify5-*.spec.ts,
tests/studio-verify5-*.spec.ts. Mutants: tmp/fr5-rs/.

## Done

1. Ran (one per invocation): runner-verify-reach (2 fail), -injection (3 fail), -resume, -orphan,
   runner-turns, runner-units, req-prod-70, req-tech-71, req-tech-75, studio, studio-verify-real
   (3 fail), studio-verify-money (1 fail), studio-verify-http. All others pass.
2. Re-judged and rewritten (all now pass; new behaviour right):
   - reach: R3 FAULT retitled closed; R2 rewritten (deep write refused, nothing made); paths RISK
     expectations (fullwidth dots, trailing dot/space, newline names now refused at write time).
   - injection: slash commands and forged-lines tests rewritten for the <creator_input> block;
     mark-note RISK rewritten (line breaks folded, forged mark stays on the same line).
   - resume: R1 FAULT retitled closed (passes).
   - studio-verify-real: S1, S2 retitled closed; S4 rewritten (headroom < 1 credit mid-voice, add
     refused); voicefail RISK rewritten (one billed 200 kept, estimated words, counted); esbuild
     RISK loosened (no esbuild process seen with a warm tsx cache; no other holder).
   - studio-verify-money: S3 retitled closed; AGENT_MAX_OUTPUT_TOKENS RISK -> plain (refused).

3. tests/runner-verify5-input.spec.ts (12: 11 pass, 1 FAULT fails as intended): exact bytes for
   11 tag cases; marks/refs inside the block; RISK unterminated/zero-width/fullwidth/entity forms
   pass through as typed; cwd '/' and no host path in any request (incl. errors, links); lease
   loss: credential 401 during wind-down, no request forwarded after the abort; R1 negatives
   (400/500/529, error after assistant, "No conversation found" in a provider error, gateway
   down) all stay `failed`.
4. tests/studio-verify5-money.spec.ts (2 pass): spend.json edited to zeros -> database still
   counted; `{}` stops the start; dry/real customers, projects and credits separate.

5. Mutation (tmp/fr5-rs/mutate.mjs, mirror tmp/fr5-rs/m, 29 mutants): 24 killed. Survivors:
   RN3 (R1 without the `!api_error_status` guard), RN4 (without the error_during_execution
   arm), RN5 (without the "no conversation found" arm): each arm alone is enough for the one
   unreadable-record case; API errors come back as subtype success, so the guard is never
   exercised. TL1/TL2 (no scrub / scrub without the real path): fsError already keeps host
   paths out of every error a test can produce; the scrub is a second line. MS2/MS3 first
   survived; killed after the reference-id test was added.
6. Gateway down on a resume: the CLI retries ~180 s, then an API error result (ECONNREFUSED):
   failed, not resume_failed; test waits for it (about 3 min).

## Findings

- FAULT (low) F-REDOS: creator-text TAG_SHAPED quadratic: 15,000 chars 0.29 s, 65,000 chars
  (studio cap) 5.0 s event-loop stall; lib/projects bounds no text length; recap re-escapes every
  earlier input on the lease-renewing loop (R1 path, worker.ts:357). Test: runner-verify5-input
  "FAULT (low): escaping the creator's text is quadratic...".
- RISK: "a < b and c > d" is escaped (‹ b and c ›): harmless, not "left as written".
- RISK: unterminated `</creator_input` (no `>`) etc. pass through; the block's real close tag
  still comes only from us (one `</creator_input>` in all cases).

## Files changed

- this file; tests/runner-verify-reach, -injection, -resume; tests/studio-verify-real, -money;
  new tests/runner-verify5-input.spec.ts, tests/studio-verify5-money.spec.ts;
  scratch (git-ignored): tmp/fr5-rs/ (mirror, mutate.mjs, results.txt)
