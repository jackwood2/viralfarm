# Handover: Verifier pass over lib/projects, lib/runner, lib/voice, lib/screening, lib/render, tools/studio (2026-12-04)

Updated as each step finishes. Authoritative over nothing.

## The task (stands alone)

A Verifier (docs/ORCHESTRATION.md role 3) reviews five modules built on 2026-12-04 and seen by no Verifier:
lib/projects (+ supabase/migrations/20261204070000_projects.sql), lib/runner, lib/voice, lib/screening, lib/render, and
tools/studio (commits "feat(runner)", "feat(projects)", "feat(projects,runner,voice,screening)", "feat(render)",
"feat(studio)"). Against docs/REQUIREMENTS.md 3.1.5, 3.1.6, 5.3, REQ-TECH-69/71 and DECISIONS-PENDING 69 to 85: re-run
their tests, attack (money across the loop, the agent's reach, prompt injection, screening, pause/resume, storage,
voice, render tool, studio), mutation-test on copies under tmp/, write attacks as tests/projects-verify-*,
runner-verify-*, voice-verify-*, render-verify-tool-*, studio-verify-* (FAULT tests fail now, RISK tests pass), set the
Status cells in docs/RTM.md ONLY for REQ-PROD-61, 63, 65 to 71, REQ-TECH-71, 74, 75, 76, and write
docs/verification/projects-runner-render-2026-12-04.md in the house style of credits-gateway-3. NOT under review and
not to be touched: lib/credits, lib/gateway, lib/ops, tests/*-verify4-*, and the RTM rows for credits/gateway (another
Verifier). No product-code change, no commit, no npm install, no real Anthropic/ElevenLabs request, do not read .env.

## Finished, with evidence

- Re-runs (one file per invocation): req-prod-63, 64, 65, 69, req-tech-74, 75, 76, projects-db, projects-media,
  project-agent-e2e: all pass. render-tool-e2e (Docker, ~30 min, run alone): 3/3 pass (sandbox draft 208 s / 7 blocks,
  final 970 s / 33 blocks for a 7-second film on 8 cores; local-gpu ran too, this machine has an NVIDIA card).
  `node tools/check-rtm.js`: all 162 rows. Typecheck: errors only in other forks' new test files at the time (re-check).
- Four forks of this Verifier did the slices; their reports are summarised in the report file:
  - runner (reach, injection, resume): tests/runner-verify-{reach,resume,injection,orphan}.spec.ts. DONE.
  - voice + screening: tests/voice-verify-money.spec.ts, tests/projects-verify-screening-money.spec.ts. DONE.
  - studio: tests/studio-verify-{real,money,http}.spec.ts, tests/helpers/studio-verify*.{ts,mjs}. DONE.
  - render tool: tests/render-verify-tool-{blocks,checks,localgpu,orphan}.spec.ts, tests/helpers/render-verify-orphan-child.ts. STILL RUNNING at the time of writing.
- Mine: tests/projects-verify-resume.spec.ts, projects-verify-fence.spec.ts, projects-verify-storage.spec.ts.
- lib/projects mutation: 20 mutants (tmp/vprr-proj-mut/mutate.py, logs impl-suite.log, verify-suite*.log).

## Findings of mine (each with its test)

- FAULT (medium) a final rendered and paid, then a pause for credits before deliver: renders/ is discarded at every
  turn end, so after the resume the final must be rendered and paid again (projects-verify-resume).
- FAULT (medium) write_file accepts and reports "Wrote" for film files copy-out silently drops (.ts, non-ASCII name,
  over CODE_MAX_FILE_BYTES): the next turn lacks them; the agent is never told (projects-verify-storage).
- FAULT (low) a reference "picture" within REFERENCE_MAX_PIXELS is stored as sent: PNG header + 20 MB junk kept
  (projects-verify-storage).
- FAULT (low) a worker fenced out while putting its video leaves an unrecorded mp4 in storage no sweep removes
  (projects-verify-fence).
- RISK: a decompression-bomb PNG (0.56 MB declaring 12000x12000) makes ffmpeg use 759 MB on the control plane.
- RISK: after the worker knows it lost its lease, its agent keeps sending model requests for up to ~1.5 s (the run
  credential is ended only when the run returns); each is charged to the creator; a frozen-then-thawed worker's
  charges after the crash report are in no crash report (report said lost 0).
- Held: SIGSTOP/SIGCONT of a real-SDK worker past its lease writes and stores nothing; cross-creator reads under
  plain/legacy/current privilege set-ups leak nothing; reference count holds under 8 racing uploads; a tampered code
  object is not restored; a record cut after a tool call is repaired by the CLI; exact-zero balance pauses before run.

Report closed (section 4.6, the render slice, unfinished). RTM cells SET for REQ-PROD-61, 63, 65 to 71, REQ-TECH-71, 74 to 76.
provisional answer: not yet; fix the studio's S1 (real mode cannot start), then yes with four precautions.
Re-runs of req-prod-66, 67, 68, 70, req-tech-71, runner-turns, runner-units, voice-tool, screening-gateway: all pass.

## In the middle of / remaining, in order

1. Wait for the render fork's report; run any Docker test it names (VPRR_DOCKER=1), alone, then remove vf-test-* containers.
2. Final run of all new verify files (one per invocation) and typecheck.
3. Set RTM Status cells for the rows listed above (re-read docs/RTM.md just before editing; other Verifier edits it).
4. Finish the report; remove "IN PROGRESS".

## RTM cells already set

All thirteen set (see the report, section 5).

## Background and clean-up

- Docker: `docker ps -a --filter name=vf-test- -q | xargs -r docker rm -f`.
- Test databases are created and dropped by each test; a killed run may leave databases named vprr_* on the local
  server (port 54329): drop them by hand if needed.
- Mutation copies: tmp/vprr-proj-mut/, tmp/vprr-runner/, tmp/vprr-voice/, tmp/vprr-studio/, tmp/vprr-render/ (git-ignored).

## Traps

- `pkill -f` with a pattern that matches your own shell kills the shell (exit 144) and can leave a mutant applied in a
  copy: re-sync with `rsync -a lib/ tmp/vprr-proj-mut/repo/lib/` and diff before trusting a copy.
- The mutation script must not count FAULT tests (they fail by design) as kills; mutate.py now ignores them.
- The frozen-worker test is timing-sensitive under heavy load (it flaked under the fork's concurrent mutation run; it
  passes alone repeatedly). M2 to M4 "kills" from that run were flakes.
- Steps of the scripted model must be synchronous functions (an async step type-fails and is not awaited).
- project_session_entries refuses DELETE: to simulate a lost tail use `set local session_replication_role = replica`.
