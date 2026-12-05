# Handover: Verifier pass "day 2" over five unverified commits (2026-12-05)

DONE. Report complete: docs/verification/day2-2026-12-05.md. RTM Status cells set (20 rows; only the Status column changed).

## Task

Verifier (docs/ORCHESTRATION.md role 3) over:
- A 3ec0430 fix(projects,voice,credits,runner,ops) the five faults (P5-1, P5-2, P5-3, V5-1, F-REDOS)
- B e7d9d94 fix(render,host,worker,engine) graphics card mode F1-F5 and the render tool's faults
- C eaf5d2a feat(commands,runner,projects) the command tool (REQ-PROD-72, REQ-TECH-79, decision 86)
- D 9a61378 feat(payments) Stripe test mode (lib/payments, REQ-MON rows, decision 92)
- E 539278b + cb784a5 Supabase storage (REQ-TECH-90) and the scripts applied to real Supabase

Answering docs/verification/fix-rounds-2026-12-04.md and docs/verification/sandbox-gpu-2026-12-04.md.
New attacks: tests/*-verify6-*.spec.ts ("FAULT (severity) ..." fails now; "RISK ..." passes).
Mutation testing on copies under tmp/. RTM Status cells for the touched rows only.

Rules: no product code (lib/, supabase/, tools/, worker/, engine/); no commit/push/stash/branch;
no npm install at root; no real Anthropic/ElevenLabs/Modal request; .env only loaded into
the Stripe test-mode and Supabase remote test processes, never printed; do not touch or judge
web/, tools/worker/, tests/helpers/web-*.ts, tests/helpers/auth-standin.ts, tests/req-prod-38.spec.ts;
one test file per vitest run for Docker/GPU/Agent SDK; host free memory above 8 GB; remove every
container started, never another's; no absolute paths, keys or the Supabase project reference in files.

## Plan

Forks, one per slice, each with docs/handover/verify-day2-<slice>.md:
a (commit A), b (commit B, render/GPU), c (commit C, commands), d (commit D, payments),
e (commit E, Supabase). I (the parent) write the report and set RTM cells.

## Done

1. Read ORCHESTRATION, BUILD-PLAN rules, both earlier reports in full; REQUIREMENTS rows of the
   slices; DECISIONS 69-95.
2. Rebuilt `viralfarm-worker:test` (b6998651c3f6) and `viralfarm-worker:gpu-test` (70c3e0995f4a)
   from this tree, 2026-12-05 02:14 UTC. (`viralfarm-worker:fix6` and `gpu-fix6` are the
   Implementer's; not ours, leave them.)
3. `npx tsc --noEmit`: only tests/helpers/auth-standin.ts fails (web-app agent's). check-rtm: 182 ok.
4. Report skeleton written (IN PROGRESS).
5. Spawned forks a, b, c, d, e (background). Each returns a report section + RTM verdicts.
   Containers present before any fork started: only `viralfarm-db-1` (the shared Postgres; never remove).

6. Fork D DONE: section 4 of the report written. RTM verdicts from D (to set at the end):
   MON-06 planned (row to reword); MON-07 failing (two subscriptions, medium); MON-08 failing
   (service_role login 500 + W28 test weakness); MON-12 passing; MON-13 passing; MON-14 failing
   (ended plan keeps credits). Mutation D: 42/56 killed, 14 survivors (W28 set role, W24, W25,
   W26, W27, W30, W10, W13, W16, W36, C7, C8, K2, K4); log tmp/v6-d/mutate.log.

7. Fork E DONE: section 5 written. RTM verdicts from E: TECH-90 failing (counting per creator not
   built; no project deletion); TECH-92 planned; TECH-91, PROD-40 planned (web app, not judged);
   TECH-11 planned (no tests/req-tech-11). Mutation E: 21/32 killed, 11 survivors (tmp/v6-e/).
   Answer (d): yes for keeping rows apart and the private bucket, with 5 conditions.

8. Fork B DONE: section 2 written. Verdicts from B: TECH-12, 41, 43 passing; TECH-42 failing
   (image scan matches SDK/jose files); PROD-61 failing (no named test; render half holds);
   PROD-71 planned; TECH-13 planned; TECH-80 planned. Mutation B: 18/27, survivors B1, B10, R3,
   R6, R7, G3, G4, G5, D1. Answer (c): own machine one job per card yes w/ conditions; shared no.

9. Fork C DONE: section 3 written. Verdicts from C: PROD-72 failing (failed start charged per
   try; read-only film/ makes the tool unusable, still charged); TECH-79 failing (record lost when
   cut inside a character); TECH-80 planned; TECH-74 passing as to commands. Mutation C: 21/36
   (survivors listed in its handover; all 6 run_command tool mutants survived).
   Answer (b): yes for isolation; no for money until 4 faults fixed + prices set.

10. Fork A DONE: section 1 written. All five faults closed; new FAULT (low) storage error
    destroys a paid final (PROD-63 failing). TECH-75 passing. Mutation A 21/31.
    Re-ran each fork's new FAULT file myself: results match (D 4F/17P, E 1F/3P, B blocks 3P,
    C money 2F/2P, A final 1F/8P).

## Next

- Nothing left for this pass. tests/supabase-remote.spec.ts is modified by the web-app agent, not by us. `npx tsc --noEmit` clean at the end.
- If cut off: read docs/handover/verify-day2-<slice>.md for each slice's state.
