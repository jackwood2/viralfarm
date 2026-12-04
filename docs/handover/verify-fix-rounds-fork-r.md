# Handover: fork R of the fix-rounds Verifier pass (the render tool's attack slice)

COMPLETE (reported to the parent Verifier).

Task: run and judge tests/render-verify-tool-{blocks,checks,localgpu,orphan}.spec.ts (one file per
invocation), judge REQ-PROD-61 (renderer half) and REQ-PROD-71. No product code, no RTM, no
report edits; do not touch the other agent's uncommitted files (lib/render, lib/host, worker/,
engine/tools/page.mjs, worker/Dockerfile.gpu*, tests/render-gpu-container.spec.ts).

## Done

- render-verify-tool-checks: 10/10 pass (checks.ts unchanged in the working tree). Covers bands, still,
  blank, truncated/corrupt/wrong length refused; RISKs: 6 s of sound on a 3 s film passes technicalFaults;
  sound in only 0.5 s passes as sound.
- render-verify-tool-blocks: 4 FAULT fail as titled, 4 pass. blocks.ts unchanged in the working tree;
  the DB tests use RenderTool's startProcess seam (no box), so failures are the committed code's.
  Edited: the late/tie test (the "late" half was a fixture mistake: the fake process ended at 10.5 s)
  rewritten as RISK (exact tie charged the next block; passes); the 35 s jump and the refused-after-
  stall tests lowered to FAULT (low); measured: idle DB unpaid 2.0-3.3 ms; DB down: stops 1 ms after.

- render-verify-tool-localgpu: 2 pass, the FAULT (low) fails as titled: sendBeacon and fetch keepalive
  from film code reach a 127.0.0.1 server past the fence (the LAN address got nothing). Mode `chrome`
  of engine/tools/page.mjs is unchanged by the working-tree diff (it only adds `gpu`): committed code.
- render-verify-tool-orphan (VPRR_DOCKER=1, Docker quiet): FAULT (medium) fails as titled: 10 s after
  the worker was SIGKILLed the container (sleep 3600) and the render (sleep 600) still run. lib/host's
  working-tree change only adds the gpu option (absent here): committed code. Containers cleaned.
- render-tool.spec.ts: 24/24 pass.
- render-tool-e2e.spec.ts (with the two CreditsCharger lines): 3/3 pass in 29 min (sandbox A 1160 s, B 267 s; local-gpu 320 s). Timings not judged (shared Docker/GPU).

## Remaining

- nothing.

## Files changed

- this file
- tests/render-verify-tool-blocks.spec.ts (the late/tie test rewritten as RISK; two FAULT titles lowered to low)
