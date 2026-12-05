# Handover: fix round 6 of the render (graphics card report + fork R's render-tool slice)

Implementer (docs/ORCHESTRATION.md role 2). Status: COMPLETE (reported to the caller).

Faults to fix (proving Verifier tests in brackets):
- F1 high: GPU textures spill into host RAM outside the cgroup (tests/render-verify5-gpu-memory.spec.ts)
- F3 medium: stale RENDER_GPU_IMAGE hangs to the timeout (render-verify5-gpu-states, "older than the commit")
- F4 medium: a render that never started costs a block (render-verify5-gpu-states, "never started")
- F5 medium: sin() hash in engine/src/city.js differs by renderer; draft/final not tied to a renderer (measured)
- F2 low: film can overwrite window.engineRenderer (render-verify5-gpu-spoof)
- orphan medium: job container survives SIGKILL (render-verify-tool-orphan, VPRR_DOCKER=1)
- blocks medium: no top-up after a slow charge (render-verify-tool-blocks); low: unpaid time while a charge waits,
  35 s stall
- localgpu low: sendBeacon/keepalive past the fence (render-verify-tool-localgpu)

Machine rules: images under new tags (viralfarm-worker:gpu-fix6 / :fix6), never touch gpu-test or test tags, only
remove own containers, host free memory > 8 GB, one test file per vitest run.

## Done

- F3: lib/render/driver.ts DRIVER_SCRIPT exits right after printing VF_RESULT (holds for any image, the script
  comes from the control plane); engine/tools/page.mjs openPage computes launchOptions before serve(). Not yet run
  against the Verifier's gpu-states test.
- blocks: lib/render/blocks.ts rewritten: catch-up (all begun blocks charged, concurrently), top-up to
  ceil(running/block) at the end, an end at the exact boundary instant is seen before charging, `open`/`release`
  (box started before block 1: F4), `canCover` (plain balance read after graceMs=100 ms real time of a waiting
  charge; counts the render's own charges already written) and `maxUnpaidMs` (15 s, at least a block).
  renderer.ts: openBox() split from startProcess(); render container lifetime = min(JOB_RENDER_MAX_SECONDS,
  render+probe timeouts + 600 s).
  render-verify-tool-blocks: all FAULTs pass; the RISK "exact tie IS charged the next block" now FAILS because the
  tie is fixed (it asserted the flaw: report it). render-tool.spec 24/24.

- orphan: lib/host/docker.ts: owner label (viralfarm.owner=<host>/<pid>/<start>, via a new optional trailing
  startArgs param so the default args stay byte-identical), lease (docker exec -i as 65534: `cat; kill -9 -1`, stdin
  a pipe from us, unref'd), sweepOrphans() once per process before the first start. Verifier orphan test PASSES
  (VPRR_DOCKER=1). Render container lifetime now min(JOB_RENDER_MAX_SECONDS, render+probe timeout + 600 s).
- F1: lib/host/gpuwatch.ts (watchdog: card free < JOB_GPU_CARD_RESERVE_MB 1024 -> kill our container's NVML-listed
  processes; 3 kills or 3 s under -> destroy; MemAvailable < JOB_GPU_HOST_RESERVE_MB 4096 -> destroy; nvidia-smi
  unreadable -> destroy). Wired in DockerHost.start for gpu; notes surface in lib/render error messages.
  New test tests/host-orphans-gpu-watch.spec.ts: 4/4 pass (sweep, lease on normal exit, textures: host fell 1347 MiB
  vs 6170 before, host floor).
  The Verifier's render-verify5-gpu-memory still FAILS, by its script: after the GPU process is killed the renderer
  keeps uploading into shared memory under /tmp (Playwright passes --disable-dev-shm-usage), the 1 GB container hits
  its own limit and the page is OOM-killed ("Target crashed"); the script does not catch page.evaluate's rejection,
  prints nothing, and `expect(out.ren)` fails on undefined. Host memory stayed bounded (1182 MiB fell). Report it.

- F2: engine/tools/page.mjs browserRenderer() (CDP SystemInfo.getInfo glRenderer + webgl status); openPage's
  `renderer` is the browser's; worker/page.mjs checks it and fresh pages re-ask the browser.
- localgpu: in `chrome` mode the page server is also the browser's proxy (--proxy-server=<base>,
  --proxy-bypass-list=<-loopback>), refusing anything not its own origin (silently: Chrome's own CONNECTs come that
  way too). Verifier localgpu test passes 3/3; engine-verify-request-fence 3/3.
- F5: engine/src/city.js integer hash (uint, lowbias32) for vSeedU and h2; engine-contract 8/8 with it.
  lib/render: a final is refused (nothing charged) if renders/draft.json names another mode; a renderer difference
  between draft and final is reported (draft_renderer_differs) and the comparison still made.
- images built: viralfarm-worker:fix6 and :gpu-fix6 (from this tree incl. city.js, page.mjs, worker/page.mjs).
- docs/research/render-gpu-memory-2026-12-05.md written; lib/render/README.md, worker/README.md updated.
- F5 renders done for gd (70 s), sd (190 s), gf (237 s); sf running; comparing with tmp/fix6-f5cmp.mjs.
  F5 numbers (worker's draftDifference, limits 3 / 30, all frames): GPU draft vs GPU final: worst mean 1.81 (f27),
  local 17.00 (f44), 0/105 over. SW draft vs GPU draft: 0.65 / 23.04 (f61), 0/105 over (before: 18.56 / 216.84, all
  105 over). SW draft vs GPU final: 1.83 / 22.84, 0/105 over. No PNG byte-identical across renderers.
- render-gpu-container.spec.ts edited (startOptionsFor calls openBox; limits expect the new maxSeconds 3000 by
  default); 8/8 pass with gpu-fix6 (incl. a full sample draft on the card through lib/render).

- Test results so far (one file per run): render-verify5-gpu-spoof 2/2 with gpu-fix6 (fails on gpu-test: proven);
  render-verify5-gpu-states 5/5 with gpu-fix6; render-verify5-gpu-args 2/2; host-verify2-tar 11/11;
  commands-units 14/14; engine-verify-shots-shape 1/1; host-verify-attacks 6/6; req-tech-43 22/22; req-tech-41 14/14
  (default image; with WORKER_TEST_IMAGE=fix6 one test fails only because it expects the default image name);
  req-tech-42 6/7: "files in the image" fails the same on the OLD image (node_modules of claude-agent-sdk and jose
  look like credentials: not this round's); render-fix6 (new) 6/6; render-tool 24/24 before the F5 test edit.
  DO NOT run two host tests at once: req-tech-41/42 share the prefix vf-test-host- and clean each other's containers.
- render-tool.spec.ts edited: the draft-vs-final test now makes its draft in the final's mode (local-gpu), since a
  final after a draft of another mode is refused (F5 decision).

- render-verify5-gpu-memory with gpu-fix6: still FAILS by its script (page crashed, out.ren undefined); host fell
  982 MiB (allowed 2048), cgroup peak 801 MiB. Report as a test to change.
- blocks.ts: a stop (refusal, fault, abort, unpaid bound) waits at most 10 s for charges still out.
- Running now: tmp/fix6-runall.sh -> tmp/fix6-results-2.log (req-tech-38 7/7 so far; then fences, hostile,
  req-tech-33, render-verify4-draft, req-tech-39, render-verify3-history, render-tool-e2e last).

- queue so far: req-tech-38 7/7, render-verify2-fence + render-verify3-fence passed, render-verify-hostile 10/11 (the
  known GAP "blank picture refused", failing since phase 3: docs/verification/render-host-pipeline-phase3); req-tech-79
  7/7, req-prod-72 3/3 (lib/commands, uses runInBlocks + DockerHost).
- sf render done (1093 s). SW draft vs SW final: 1.80 / 22.62, 0/105 over. SW final vs GPU final: 0.63 / 18.71
  (f122), 0/210 over. F5 measurement complete.
- req-tech-39 11/11. render-verify3-history 2/4: the two "escapes about 96 % of renders" FAULTs of phase 3
  (docs/verification/render-host-pipeline-phase3), sampled order check, not this round. render-tool-e2e 3/3 with
  fix6 (sandbox A 1130 s, B 266 s, local-gpu with the proxy fence 315 s). typecheck clean. No container of mine left.
- docs/research/render-shader-hash-2026-12-05.md written (F5 numbers).
- req-tech-33 19/19. render-verify4-draft 4 FAULTs fail - the SAME 4 fail on a copy of HEAD (measured): not this round.

## Decisions (for the report)

- box started before block 1 (ViralFarm absorbs an idle container start when block 1 is refused);
- final refused before charge if the draft's mode differs; a renderer difference within a mode is reported;
- unpaid bound: 100 ms grace then a lock-free balance read; 15 s (or a block) hard limit;
- watchdog reserves 1024 MiB card / 4096 MiB host / 200 ms (placeholders);
- proxy fence only in chrome mode; render container lifetime = render + probe timeouts + 600 s.

## Measured (F1)

- baseline gl-egl, 1 GB container, 8000 MiB textures: host fell 5632 MiB, cgroup 255 MiB (reproduced).
- --use-angle=vulkan: still spills (host fell 3190 MiB). --force-gpu-mem-available-mb=512: no effect (5941 MiB).
- below the card's capacity (1500, 3500 MiB) the host falls only by the cgroup's own use: spill starts when the card
  is full. NVML per-process "Used GPU Memory" counts card memory only (stuck at ~3.8 GB while 8 GB were allocated).
- the other agent's renders were on the card during these runs (GPU processes of ~0.8 GB each).
- plan: a watchdog in lib/host for gpu containers: stream the card's free memory (nvidia-smi -lms); when it falls
  under a reserve, kill the processes of OUR containers that hold the card (NVML pids mapped by /proc/<pid>/cgroup to
  the container id; killed by docker exec as the job user using NSpid); escalate to destroy; and a host
  MemAvailable floor that destroys our gpu containers.
- CDP SystemInfo.getInfo gpu.auxAttributes.glRenderer gives the browser's own renderer (with driver version):
  NVIDIA with the card, llvmpipe without. For F2.

## Remaining

- F5 numbers; run Verifier tests gpu-states, gpu-spoof, gpu-memory (WORKER_GPU_TEST_IMAGE=viralfarm-worker:gpu-fix6),
  render-gpu-container, render-tool-e2e?; typecheck; final report.

## Files changed

- this file; lib/render/driver.ts; engine/tools/page.mjs; lib/render/blocks.ts; lib/render/renderer.ts;
  lib/render/box.ts; lib/host/docker.ts; lib/host/gpuwatch.ts (new); lib/host/index.ts; lib/host/types.ts;
  tests/host-orphans-gpu-watch.spec.ts (new); engine/src/city.js; worker/page.mjs; lib/render/README.md;
  worker/README.md; docs/research/render-gpu-memory-2026-12-05.md (new); scratch (git-ignored tmp/): fix6-mem.mts,
  fix6-f5.mts, fix6-f5cmp.mjs
