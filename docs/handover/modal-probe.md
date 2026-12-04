# Handover: the Modal probe (GPU WebGL in a Modal Sandbox), 2026-12-04

Status: DONE (Implementer), 2026-12-04 23:40 UTC. Uncommitted. Results: `docs/research/modal-probe-2026-12-04.md`.

## The task (stands alone)

Measure on the owner's Modal account, spending at most USD 3.00 in total (stop paid work at USD 2.50):
1. the token works, workspace, environment, plan limits;
2. build the worker GPU image on Modal from `worker/Dockerfile.gpu` and publish it as a named Modal Image
   (`viralfarm-worker-gpu`); list the build context first (no .env, tmp/, .git);
3. THE QUESTION: in a GPU Sandbox (T4) with the network blocked, does headless Chrome get hardware WebGL
   (`UNMASKED_RENDERER_WEBGL` names NVIDIA)? nvidia-smi, libraries, device nodes, flags tried; GPU plus
   blockNetwork together; running as a non-root user; sandbox start times (first, second);
4. only if 3 works: the sample film's draft (and final, and a CPU-only draft at 8 cores) in the Sandbox, timed
   against local (draft 82-105 s, final 227-292 s);
5. write `docs/research/modal-probe-2026-12-04.md`; reusable scripts in `tools/modal-probe/` (refuse to run without
   `--spend-limit`, print nothing of the token, always terminate what they start).
Allowed files: `tools/modal-probe/`, `docs/research/`, this file, scratch under `tmp/`. No commits. Token only from
`.env` (MODAL_TOKEN_ID, MODAL_TOKEN_SECRET), only those two passed to Modal processes, never printed.

## What exists on Modal right now (keep TRUE at all times)

Checked 23:39 UTC: `modal container list --json` -> `[]`; `probe.mjs status` -> 0 sandboxes; `modal volume list`,
`modal secret list` -> empty.
- Named Image `viralfarm-worker-gpu:latest` = `im-BU7XnK0BbqexYZlhM3kX6e`. Not running; KEPT on purpose for the
  adapter task (delete: `$W $M image names delete viralfarm-worker-gpu`).
- App `viralfarm-modal-probe` (ap-nk0lHq40N7bX4nZcVxXEVY): `stopped` (`modal app stop -y`), 0 tasks.
- App `modal-image-build` (ap-TXLN6JQqsFZRbDDieS1mGN): `stopped`, 0 tasks.
- No sandbox, container, volume, secret, schedule or web endpoint.

How to check (from the repository root; W=tools/modal-probe/with-modal-env.sh, M=tmp/modal-venv/bin/modal):
`$W $M app list` (running/ephemeral apps), `$W $M container list` (running containers, incl. sandboxes),
`$W $M image names list`, `$W $M billing summary --json`.
How to remove: `$W $M app stop <app-id>`; `$W $M container stop <container-id>`; named image:
`$W $M image names delete viralfarm-worker-gpu`.

## Money

Limit USD 3.00 total, stop at 2.50. Prices (Modal's own, `modal billing rates`, 23:2x UTC, and modal.com/pricing
"Per second" tab): T4 "$0.54 / hour" = "$0.000150 / sec"; CPU (Sandbox) "$0.1419 / core / hour" = "$0.00003942 /
core / sec"; Memory (Sandbox) "$0.024 / GiB / hour" = "$0.00000667 / GiB / sec"; Functions: CPU "$0.0000131 / core /
sec", memory "$0.00000222 / GiB / sec". Sandboxes billed at "max(request, actual)": every sandbox here is created with
cpu = cpuLimit and memoryMiB = memoryLimitMiB so its cost is bounded by duration x request. Image builds: no price
found on the pricing page; read off `modal billing report` afterwards.

Account figure before anything: `modal billing summary --json`: metered_cost 0, billed_cost 0 (this month).

| # | What | Start (UTC) | End (UTC) | Resources | Cost (computed, rounded up) |
|---|---|---|---|---|---|
| 1 | image build `viralfarm-worker-gpu` | 23:22:27 | 23:24:06 | Modal's builder (98 s wall) | Modal's report: CPU 0.00151 + memory 0.00012 + egress 0.00002 = 0.00166 -> 0.01 |
| 2 | sandbox sb-FCGuB0E5Mye9FCP4lgBiDC (gpu-check, argv bug) | 23:25:10 | 23:25:34 | T4, 4 cores, 8 GiB, lifetime cap 480 s | 25 s x $0.000361 = 0.0091 -> 0.01 |
| 3 | sandbox sb-vKyFbS2PJS2WdZLEofVp2u (gpu-check) | 23:25:58 | 23:26:35 | T4, 4 cores, 8 GiB, lifetime cap 480 s | 38 s x $0.000361 = 0.0137 -> 0.02 |
| 4 | sandbox sb-bK5nz2Bn9L3TaVhPLf0MUu (draft, T4) | 23:27:25 | 23:29:08 | T4, 8 cores, 16 GiB, cap 600 s | 104 s x $0.000572 = 0.0595 -> 0.06 |
| 5 | sandbox sb-RE8XpH7C5oHunS9UWKTcbE (final, T4) | 23:29:25 | 23:34:35 | T4, 8 cores, 16 GiB, cap 900 s | 310 s x $0.000572 = 0.1773 -> 0.18 |
| 6 | sandbox sb-01M91PJB9V9MYD7H4JHAEBZ1MV (software draft) | 23:34:55 | 23:37:49 | no GPU, 8 cores, 16 GiB, cap 900 s | 174 s x $0.000422 = 0.0734 -> 0.08 |

TOTAL: USD 0.36 (ledger, rounded up; 0.335 unrounded). Paid work stopped at 23:37:49 (all steps done).
Modal's own, 23:39 UTC: `billing report --for today`: $0.203 (T4 0.0681, CPU 0.0995, memory 0.0337, build 0.0017);
`billing summary`: metered 0.30, credits -0.30, billed 0. Modal charged GPU sandboxes' CPU/memory at list (not 3x)
rates (inference from the figures: research note §4). Modal's own report at 23:27 (lags): build 0.0017 + probe app T4 0.0030,
memory 0.0004, CPU 0.0011.

## Done, with evidence

- Step 1 (free): token works (`modal token info` names the token, a workspace and its user; created 2026-12-04
  23:12 GMT); one environment `main`; no apps, no containers; billing this month 0. Plan limits are not shown by
  the CLI. TRAP: `modal token info` prints the token ID on its `Token:` line: filter it (`| grep -v '^Token'`).
- Modal CLI 1.7.0 in `tmp/modal-venv`; JS SDK `modal` 0.12.0 in `tmp/modal-js` (scratch package.json, not the repo's).
- Build context checked (`tools/modal-probe/list-context.py worker/Dockerfile.gpu .`, Modal's own context code):
  44 files, 0.43 MB = exactly the git-tracked files under engine/, worker/, package.json, package-lock.json;
  dockerignore used `worker/Dockerfile.gpu.dockerignore`; no .env, .git, tmp/, node_modules.
- Base image digest is a multi-arch OCI index with linux/amd64 and linux/arm64 entries (`docker manifest inspect`).

- Step 2 DONE: `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal image build -t viralfarm-worker-gpu -f worker/Dockerfile.gpu .`
  from the repository root: 98 s wall (base layer FROM 50.2 s, the rest 33.7 s), exit 0, log `tmp/modal-probe/build.log`.
  Modal's Dockerfile implementation ran every step unchanged (apt pin check passed for amd64, npm ci, fonts).
  The build printed `identity: viralfarm-worker x64 3508946b307fb734`: the SAME identity as the local
  `viralfarm-worker:gpu-test` built from the same files (docs/handover/render-gpu-container.md).

- Step 3 DONE, answer YES: T4 sandbox (gVisor, blockNetwork) gives hardware WebGL. Raw output:
  `tmp/modal-probe/2026-12-04T23-25-5*-gpu-check/` (inspect-root.txt, inspect-user.txt, renderers-uid0/1001.jsonl,
  worker-one-frame.txt, exec-timeout.txt). Kernel `4.19.0-gvisor`; Tesla T4 15360 MiB, driver 620.70.06, CUDA UMD 13.5;
  devices /dev/nvidia5 (not nvidia0), nvidiactl, nvidia-uvm, nvidia-uvm-tools, all crw-rw-rw-, NO /dev/dri;
  NVIDIA_DRIVER_CAPABILITIES=all; Modal mounts libEGL_nvidia, libGLESv2_nvidia, libnvidia-glcore/eglcore/glsi,
  10_nvidia.json, nvidia_icd.json, 15_nvidia_gbm.json (read-only 9p binds). Renderers (root and uid 1001 the same):
  no flags / --enable-gpu / --use-gl=egl -> SwiftShader; gl-egl -> `ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2,
  OpenGL ES 3.2)`; Vulkan flags -> `ANGLE (NVIDIA, Vulkan 1.4.357 (NVIDIA Tesla T4 (0x00001EB8)), NVIDIA)`;
  gl-egl as uid 1001 WITHOUT --no-sandbox (Chromium's own sandbox) -> NVIDIA too. The worker's own one-frame render
  in gpu mode as uid 1001: exit 0, renderer T4, 16-17 s. Network: only `lo`, DNS no answer, fetch EAI_AGAIN.
  Root in the box: CapEff a80c15fb, NoNewPrivs 1; `setpriv --reuid=1001 --regid=1001 --clear-groups
  --no-new-privs` -> CapEff 0, devices still rw. Start: create() 0.9 s / first exec 2.8 s (first after build);
  0.5 s / 1.6 s (second). Exec timeoutMs 3000: the SDK threw "Deadline exceeded while streaming stdio"; all 3
  child `sleep`s (background, setsid, foreground) were STILL RUNNING 2 s later, reparented to pid 1.

- Step 4a DONE: draft on T4, 8 cores, 4 browsers, uid 1001, blockNetwork: driver 97.9 s (syncReport 39.2 s +
  renderFilm 58.4 s); sandbox 102.7 s create-to-terminate; card peak 2316 MiB, busy 8.6 % avg; renderer T4 on
  record; file 540x960, 15 fps, 105 frames, 7.000 s, h264+aac, decodes cleanly (ffprobe/ffmpeg -xerror locally),
  3.87 MB copied out in 0.4 s (exec `cat`, binary mode). Local 8/4: 81.7 s (lib/render, includes probe + container).

- Step 4b DONE: final on T4, 8/4, uid 1001: driver 304.7 s (syncReport 177.1 s + renderFilm 127.4 s); sandbox
  309.5 s; card peak 3023 MiB, busy 6.9 %; 1080x1920, 30 fps, 210 frames, 7.000 s, decodes cleanly; 15.5 MB out
  in 1.1 s. Local 8/4: 226.9 s.

- Step 4c DONE: software draft (no GPU, 8 cores, 4 browsers, ENGINE_BROWSER=swiftshader): driver 170.0 s (sync
  58.3 + renderFilm 111.2); sandbox 173.9 s; 540x960, 105 frames, 7.000 s, decodes cleanly. Local software 8/4:
  205.4 s. create() 0.1 s, first exec 0.9 s (V2 backend, `sb-01M91...` id form).
- Step 5 DONE: `docs/research/modal-probe-2026-12-04.md`; scripts in `tools/modal-probe/`.

## In the middle of

- Nothing.

## Remaining (not done; listed in the research note §7)

- Plan limits; several GPU sandboxes at once; L4/A10; fewer cores per T4; the page probe in the sandbox; the
  software final; in-box limits (prlimit, size-limited mounts) under gVisor; the adapter itself (task 25).

## Commands that worked

- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal image build -t viralfarm-worker-gpu -f worker/Dockerfile.gpu .`
- `tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0.20 gpu-check --lifetime 480`
- `tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0 status` (and `cleanup`)
- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal billing report --for today --show-resources`
- `tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0.40 render --kind draft --cpu 8 --memory 16384 --concurrency 4 --lifetime 600`
  (final: `--kind final --lifetime 900 --spend-limit 0.55`; software: add `--gpu none --lifetime 900 --spend-limit 0.40`)
- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal app stop -y <app-id>` (without -y it aborts: no tty)

## Traps

- `.env` holds other keys (Anthropic, ElevenLabs): pass ONLY the two MODAL_ variables to Modal processes
  (`tools/modal-probe/with-modal-env.sh` clears the environment and exports only those two plus PATH/HOME/LANG/TERM).
- `modal token info` prints the token ID: never run it unfiltered into a file.
- `modal app stop` needs `-y` when run non-interactively.
- `apps.fromName(..., { createIfMissing: true })` leaves an app listed `deployed` (0 tasks): stop it at the end.
- An exec's `timeoutMs` does NOT kill the processes it started (measured); only terminate() does.
- `probe.mjs status` lists only sandboxes the list call returns (running ones); `modal container list` is the
  account-wide check.
