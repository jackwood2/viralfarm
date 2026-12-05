# Handover: fork B2 (commands, host watchdog, render slots of e07c0b8)

Parent: `docs/handover/verify-day2-web.md`. Only fork using the graphics card. Containers prefixed `vf-v7b2-`.
Mutation copies `tmp/v7-b2/`. New tests `tests/{commands,host,render,engine}-verify7-*.spec.ts`.

## Steps done
- Read the e07c0b8 diffs (commands, host gpuwatch/docker/types, render renderer/slots/box/config, engine page.mjs gpuGuard).
- host-verify6-gpu-watch: 5/6 pass. Burst FAULT still fails: host fell 1235 MiB, cgroup 193 (1042 beyond; was 1.5-1.9 GB).
  Fails-open FAULT now passes (closed). Two-jobs FAULT now passes (closed in one process).
- commands-verify6-money: 3/4; the disputed slow-then-refused test gets `error` (no canCover in its set-up; maxUnpaid 500 ms).
- render-verify6-blocks 3/3.
- Implementer's tests: commands-fix-day2 29/29, commands-fix-day2-credits 1/1, host-fix-day2-gpu-watch 15/15,
  render-fix-day2 7/7, commands-units 14/14.

- commands-verify6-container 12/12 (missing-image FAULT and read-only FAULT now pass: closed); engine-fix-day2-gpu-cap 7/7;
  req-tech-79 7/7; req-prod-72 3/3. No vf-v7b2 container left after each.
- NEW tests/engine-verify7-gpu-cap.spec.ts: 1 FAULT (low) fails (5 bypasses: getParameter, Map.prototype.get,
  Function.prototype.call, copyTexImage2D, deleting attached textures; 1536 MiB made under 768, card +2.1 GB), 2 pass.
- NEW tests/host-verify7-gpu-watch.spec.ts: 3 FAULT fail: several cards (innocent on big card killed and blamed,
  medium); two worker processes (innocent killed not at fault, low); host near reserve: container using memory within
  its limit -> all card containers destroyed "not at fault" -> refund (low, real card).
- REWROTE commands-verify6-money slow-then-refused under a plain title (Implementer right: no canCover in that set-up ->
  `error` "not confirmed in time" within 1.5 s; with canCover -> `credits`); added RISK: a late-written block is paid
  though nothing ran. 5/5 pass.
- Requirements drift for the owner: the automatic render refund is the alternative decision 72 rejected; REQ-PROD-58
  says nothing is returned except as 61 and 64 (by hand) say.

- NEW tests/render-verify7-slots.spec.ts 3/3 (2 RISK: no fairness between creators; slots per process).
- NEW tests/commands-verify7-record.spec.ts 1/1 (3,000 random commands, Postgres octet_length <= 4096): fault 3 closed.
- Burst re-run twice more: beyond-cgroup 1042, 731, 995 MiB (was 1.5-1.9 GB): reduced, not closed.
- req-tech-89 16/16 (+3 skipped) and req-prod-58 21/21 pass. NOTE: lib/host/index.ts, lib/render/renderer.ts,
  lib/commands/index.ts carry ANOTHER agent's uncommitted Modal host-selection lines (hostFromEnv, default docker),
  plus untracked lib/host/modal.ts, select.ts, tests/req-tech-89.spec.ts: not judged here; tests ran on that tree.
- Mutation run started in background: tmp/v7-b2/mutate.mjs, log in the scratchpad b2/mut.log (46 mutants, fast tests).

- req-tech-41 14/14, req-tech-43 22/22, req-tech-42 6/7 (same 5 library files as day 2: jose, Agent SDK; not keys).
- Mutation (first 16): G1-G9, G11-G15 killed; G10 (stream every 1 s) and G16 (docker.ts hostCaused ignoring the
  job's fault: every film filling the card would be returned) SURVIVED. Added a card test to host-verify7 ("a film that
  fills the card ... is NOT marked host-caused") to cover G16/G17.
- Read, not run: a film that stalls the driver so nvidia-smi takes > 5 s -> fail closed destroys EVERY watched
  container on the machine "not at fault" (all returned). Not run: would risk hanging the owner's desktop card.

- Mutation complete (46 mutants, tmp/v7-b2, log in the scratchpad b2/mut.log): 38 killed. Survivors: G10 (stream
  every 1 s), G16 (now killed by the new card test in host-verify7), G17 (at-fault not sticky), L2 ('*' never clashes:
  RENDER_GPU_DEVICES=all or local-gpu would run two renders on the card), L4 (equivalent), R6 (equivalent), R7 (technical
  not turned into error under watchdog notes), K1 (block 1 charged after the turn ended), K2 (the production factory
  without the balance check).
- render-gpu-container 8/8, req-tech-12 1/1. tsc clean for this fork's files. No vf-v7b2 container left.

## Status
COMPLETE: findings handed back to the parent.
