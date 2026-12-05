# Handover: Verifier pass over 4ef0cd5 + 7c6ab58 (web app), e07c0b8 (day-2 fixes), 7c6ab58 (projects, db, ops)

Role: Verifier (docs/ORCHESTRATION.md role 3). Report: `docs/verification/web-and-fixes-2026-12-05.md`
(IN PROGRESS until the top line says COMPLETE). Started 2026-12-05.

## State at start
- Branch yesh/overnight-2026-12-04, clean tree, HEAD 29bb203.
- Docker: `viralfarm-db-1` (ours, local Postgres) and `magical_chebyshev` (hello-world, not ours) only.
  Images present before this pass: viralfarm-worker:gpu-fix7 (built ~23 min before start, NOT ours:
  another agent; do not touch), :gpu-test, :test, :gpu-fix6, :fix6, postgres, hex, hello-world.
- Host: 31 GB, ~27 GB available. GPU 6 GB, 181 MiB used.

## Plan
Forks of this Verifier, each with its own handover file:
- W  (`verify-day2-web-w.md`): web app attacks (A, plus web parts of C), browser, headers, secrets grep, load.
- B  (`verify-day2-web-b.md`): e07c0b8 (payments, commands, host watchdog, render slots, WebGL cap).
- C  (`verify-day2-web-c.md`): 7c6ab58 lib/projects stop/step/remake, usage, lib/db pool, lib/ops, remote Supabase.
Parent: reads the forks' results, re-runs every FAULT file, writes the report, sets RTM cells.

## Steps done
- [x] Read ORCHESTRATION, BUILD-PLAN rules, day-2 report, REQUIREMENTS 3.1.2/3.1.5-3.1.7/3.2/5.2/5.3/5.4, DECISIONS 69-95, RTM rows.
- [x] `npm --prefix web run build` at HEAD (web/.next current). Forks must not rebuild web/.next.
- [x] Rebuilt `viralfarm-worker:test` (3605dd8694fc) and `:gpu-test` (6c651057b292, cache-identical) from this tree.
- [x] Forks started (5): W1 web security surface, W2 web runtime + worker entry + named web tests, B1 payments,
      B2 commands/host/render (only one using the card), C projects/db/ops/remote Supabase. Each has
      `docs/handover/verify-day2-web-<w1|w2|b1|b2|c>.md` and tests `tests/*-verify7-*.spec.ts`; mutation copies `tmp/v7-<x>/`.

- [x] check-rtm: 183 live requirements have a row. `npx tsc --noEmit`: clean (before forks wrote tests).

- [x] Monitor on host memory (alerts under 10 GB available).
- NOTE: another Implementer (Modal adapter, `docs/handover/modal-adapter.md`) is editing the SAME working tree,
  uncommitted: lib/host/modal.ts, select.ts, a one-line `hostFromEnv` in lib/commands/index.ts and lib/render/renderer.ts,
  package.json. Default host stays Docker. Say in the report that tests ran on that tree.
- [x] B1 (payments) done: results in its handover and folded into the report section B1; FAULT files re-run, confirmed.
- [x] W2 (web runtime, worker entry, named web tests) done: report section A2; FAULT files re-run, confirmed.
- [x] W1 (web security surface) done: report section A1; FAULT files re-run, confirmed. Waiting on B2 and C.

- COMPLETE: report marked COMPLETE (plain answers, sections A1, A2, B1, B2, C, REQ-PROD-74, rows, not checked, state);
  26 RTM Status cells set (only the Status column changed; check-rtm passes); memory monitor stopped; containers as at
  start. The running vitest processes on req-tech-89 belong to the Modal Implementer, not this pass.
- RESUMED on the Orchestrator's word (interim report understood; finish). B2 and C done; their FAULT files re-run by the
  parent: projects-verify7-stop-step-remake (2 FAULT fail), engine-verify7-gpu-cap (1 FAULT fails), host-verify7-gpu-watch
  (3 FAULT fail), host-verify6-gpu-watch 6/6 (burst passed this time: flaky at its 1 GB bound). Fixed a type error in
  tests/web-verify7-surface.spec.ts (Buffer body). REQ-PROD-74 re-read at 45f4337: committed code refuses a message
  sent during work (409), the row now says it is kept: failing. Do NOT re-test web/, lib/payments, tools/worker: an
  Implementer is changing them (uncommitted). Next: report sections B2, C, plain answers, rows; RTM cells; COMPLETE.
- (earlier) STOPPED by the caller before B2 (commands/host/render) and C (projects/db/ops/remote) handed back; both were in
  their mutation runs. Their results are in `verify-day2-web-b2.md` and `verify-day2-web-c.md`. RTM cells NOT yet set;
  report still IN PROGRESS (sections A1, A2, B1 written; plain answers, B2, C, rows pending).

## Next
- Wait for the forks; re-run each FAULT file; write the report; set RTM cells; check-rtm; containers clean.
- If cut off: read each fork's handover file; forks that finished have their results in it.
