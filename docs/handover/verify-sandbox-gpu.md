**DONE 2026-12-05.** Report: docs/verification/sandbox-gpu-2026-12-04.md (COMPLETE).

# Handover: Verifier pass over RENDER_MODE=sandbox-gpu (e5772fe, e953f55)

Role: Verifier (docs/ORCHESTRATION.md role 3). Report: docs/verification/sandbox-gpu-2026-12-04.md (IN PROGRESS until marked complete).
Rules: no product-code edits (lib/, worker/, engine/, tools/, supabase/); no RTM/REQUIREMENTS edits; no commit/push/stash/branch
switch; no npm install; no sudo; no host settings; no .env; remove every container started. Leave lib/projects, lib/voice,
lib/runner, lib/credits alone (another agent). New tests: tests/render-verify5-gpu-*.spec.ts, one file per vitest run.

## Steps
1. [done] Read ORCHESTRATION, BUILD-PLAN rules, both diffs.
2. [done] Default-mode docker args unchanged byte for byte: tests/render-verify5-gpu-args.spec.ts (2 passed), against the real parent-commit lib/host read from git.
3. [mostly done] Container attacks with the card (network, writes, caps, sockets, NVIDIA mounts, persistenced mask, ioctls, two containers, memory exhaustion, leftovers).
4. [done] Software-renderer refusal: spoof FAULT confirmed, tests/render-verify5-gpu-spoof.spec.ts (1 pass, 1 FAULT fails).
5. [done] Failure states: tests/render-verify5-gpu-states.spec.ts: F3 stale image hang (charged to timeout), F4 start failure charged a block; 3 RISK pass. In report. (no card, busy card, wrong image, default image) and charging.
6. [done] Limits with the card (inspect + pids test), in the report.
7. [done] Picture check: GPU draft x2 and final x2 identical; GPU draft vs final within limits; software vs GPU far outside (F5). and determinism (gpu twice; gpu vs software).
8. [done] Report complete; all my containers removed (docker ps -a shows only viralfarm-db-1 and an old hello-world).

## Notes so far
- The renderer string the worker checks is `window.engineRenderer`, a page global set by engine/src/driver.js in the same
  JS realm as the film's code (engine/tools/page.mjs reads it with page.evaluate). Spoofing candidate.

## Findings so far (details in the report)
- F1 HIGH: a film's WebGL textures beyond the card's memory spill into HOST RAM through the NVIDIA kernel driver, NOT counted
  in the container's memory cgroup. Measured: container limit 1 GB, cgroup ~230 MiB, host "used" 4 GB -> 14.4 GB with 12 GB of
  textures; released when the browser closed. No bound but host RAM. Test to write: tests/render-verify5-gpu-memory.spec.ts.
- F2 LOW: the renderer string is `window.engineRenderer`, a global the film can overwrite (spoof). Mid-render GPU crash
  itself is handled (context lost -> renderAt throws; after 3 crashes WebGL is disabled, fresh page refused, no SwiftShader).
  Test to write: tests/render-verify5-gpu-spoof.spec.ts. Browser-side truth: CDP SystemInfo.getInfo.
- Network: all refused (TCP/UDP/DNS/bridge/metadata/IPv6, host abstract X socket @/tmp/.X11-unix/X1 ECONNREFUSED). Persistenced
  mask effective (ENOENT; socket bind is UNDER the mask in mount order); no socket files at all in the container.
- caps 0, NoNewPrivs 1, seccomp 2; exec'd job user has groups 1001 only (no video/render): /dev/dri not openable; /dev/nvidia* 0666.
- RISK: /run/nvidia-ctk-hook<uuid> tmpfs is rw, mode 1777, NOT noexec, but full (4k, 0 bytes free): empty files only.
- CUDA compute works as job user (capabilities=graphics does not restrict). NVML hides processes (n=0). Freed card memory is
  scrubbed (2 GB pattern written by A, B scanned 5.4 GB: 0 non-zero words). ld.so trick blocked by noexec.
- Card memory filled (native 5.4 GB, or WebGL 12 GB): the other container's render succeeded, byte-identical output; desktop
  (Xorg, gnome-shell) survived.
- Charging: block 1 is charged before start in every mode, so a gpu start failure costs a block (to confirm by test).
Scratch: start.sh / args.mts / gpuprobe.c / tex.mjs / crash.mjs in the session scratchpad (not in repo).
Containers of mine: vf-verify5-a, -n, -m, -p, -s (remove at end); tests use prefixes vf-verify5-mem-, -spoof-, -st-.
F1 test written and run: FAILS as expected (host MemAvailable fell 6170 MiB, cgroup peak 262 of 1024 MiB).
