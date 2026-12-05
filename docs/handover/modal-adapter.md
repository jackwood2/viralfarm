# Handover: the Modal host adapter (REQ-TECH-89, the charging facts of REQ-TECH-80), 2026-12-05

Status: DONE 05:16 UTC (Implementer). Uncommitted. Nothing running on Modal. Uncommitted. Keep this file current after every step: the session can be cut off
without warning and anything left running on Modal costs money.

## The task (stands alone)

Build a second implementation of lib/host's container interface on Modal Sandboxes (DECISIONS-PENDING 89), chosen by
`JOB_HOST=docker|modal` (Docker stays the default; every existing test keeps passing), for the render container (T4)
and the processor-only command container. Tests first: the host suites runnable on Modal by `JOB_HOST_TESTS=modal`,
`tests/req-tech-89.spec.ts`, an offline stand-in for Modal's API. Rebuild the worker images on Modal from the current
tree, pinned by image id; `tools/modal/build-image.*` and `tools/modal/costs.*`. Then one render of the sample film
(draft and final) through lib/render with `JOB_HOST=modal`, one command session through lib/commands.
Money: hard limit USD 2.50 for this task, stop paid work at USD 2.00 (owner's overall Modal testing limit USD 10).
Do not edit lib/render, lib/commands (one-line host selection excepted), lib/projects, lib/runner, lib/credits,
lib/gateway, lib/payments, lib/db, web/, tools/worker, tools/studio, worker/ existing files, engine/, supabase/,
docs/REQUIREMENTS.md, docs/RTM.md, docs/evidence/, tests/*-verify*. No Docker image rebuilt or retagged; no
container removed that this task did not start. No commit.

## What exists on Modal right now (keep TRUE at all times)

Checked 05:11:52 UTC: `modal container list --json` -> `[]`; `tools/modal/sandboxes.mjs list` -> `[]`; every app `stopped`
(`viralfarm-jobs` ap-pE620kcO1H4ADe1vd3CHu7 stopped with `modal app stop -y`; two `modal-image-build` apps stopped).
- Named Image `viralfarm-worker-cpu-2026-12-05` = `im-cpLbx6aA24QLbkiXatWp8O` (worker/Dockerfile, this tree incl. the
  `modal` dependency). Not running. KEPT on purpose: MODAL_IMAGE_ID.
- Named Image `viralfarm-worker-gpu-2026-12-05` = `im-tt1oHRnO1egU2ISZcLW1Sx` (worker/Dockerfile.gpu). Not running. KEPT:
  MODAL_GPU_IMAGE_ID. Both print identity `viralfarm-worker x64 81f03b4a47fb70fc`.
- Named Images `viralfarm-worker-gpu:latest` (`im-BU7X...`, older tree) and `viralfarm-worker-gpu-py:latest` (the
  Function probe): from earlier tasks, not running. Delete: `$W $M image names delete <name>`.
- No sandbox, no container, no running app, no volume, no secret. A `ModalHost` start re-creates the app `viralfarm-jobs`.

How to check (repository root; W=tools/modal-probe/with-modal-env.sh, M=tmp/modal-venv/bin/modal):
`$W $M app list`, `$W $M container list`, `$W $M image names list`, `$W $M billing summary --json`.
How to remove: `$W $M container stop <id>`; `$W $M app stop -y <app-id>`.

## Money

Account figure before this task (`modal billing summary --json`, 04:13 UTC): `metered_cost` 0.38002424 (this month),
`billed_cost` 0 (covered by credits).

Rates (Modal's, `docs/research/modal-probe-2026-12-04.md` §1): T4 $0.000150/s; Sandbox CPU $0.00003942 per core-s and
memory $0.00000667 per GiB-s (3x; the ledger uses them for every Sandbox, the most it can cost; GPU Sandboxes were
billed at the list rate, a third, on two bills).

| # | What | Start (UTC) | End (UTC) | Resources | Cost (computed, rounded up) |
|---|---|---|---|---|---|
| 1 | image build cpu (worker/Dockerfile) | 04:27:04 | 04:27:46 | Modal's builder, 42 s | about 0.002 (yesterday's build: 0.0017) -> 0.01 |
| 2 | image build gpu (worker/Dockerfile.gpu) | 04:27:52 | 04:28:30 | Modal's builder, 38 s | -> 0.01 |
| 3 | live REQ-TECH-89, run 1: 3 Sandboxes (guarantees 2 s, lease 35 s, orphan about 5 s) | 04:28:56 | 04:29:37 | 0.25 core, 1 GiB each | 42 s x 0.0000165 = 0.0007 -> 0.01 |
| 4 | live REQ-TECH-89, run 2: 1 Sandbox (guarantees) | 04:30:01 | 04:30:39 | 0.25 core, 1 GiB | 39 s -> 0.01 (Modal's own figure for it: $0.00040) |

| 5 | REQ-TECH-41 on Modal, run 1: 15 Sandboxes (2 s to 56 s each) | 04:31:25 | 04:34:08 | 2 cores, 4 GiB each | 175 s x 0.000105 = 0.018 -> 0.02 |
| 6 | probe: what the job's user can write (one Sandbox) | 04:35:04 | 04:35:07 | 1 core, 1 GiB | 3 s -> 0.01 |

| 7 | REQ-TECH-41 on Modal, run 2: 14 Sandboxes | 04:37:10 | 04:40:20 | 2 cores, 4 GiB each | 0.018 -> 0.02 |
| 8 | REQ-TECH-42 on Modal, runs 1 and 2: 8 Sandboxes | 04:40:05 | 04:41:48 | 2 cores, 4 GiB each | 0.003 -> 0.01 |

| 9 | REQ-TECH-43 on Modal: 24 Sandboxes | 04:41:58 | 04:47:40 | mostly 2 cores, 4 GiB | 0.041 -> 0.05 |
| 10 | probe: memory limit, user namespaces, processor (one Sandbox, held until its 180 s lifetime) | 04:48:35 | 04:51:51 | 0.5 core, 256 MiB | 196 s -> 0.01 |

| 11 | host-verify-attacks on Modal: 6 Sandboxes (one streamed a 3 GB stdout flood for 195 s) | 04:55:44 | 04:59:51 | 2 cores, 4 GiB | 0.027 -> 0.03 |

| 12 | render draft through lib/render, T4 | 05:00:19 | 05:02:24 | T4, 8 cores, 16 GiB | 124 s x 0.000572 = 0.071 -> 0.08 (Modal: $0.0343) |
| 13 | render final through lib/render, T4 | 05:02:25 | 05:07:57 | T4, 8 cores, 16 GiB | 332 s x 0.000572 = 0.190 -> 0.19 (Modal: $0.0942) |
| 14 | command session, run 1 (my test's fault; its Sandbox terminated by hand at 05:08:39) | 05:07:58 | 05:08:39 | 1 core, 2 GiB | 41 s -> 0.01 |
| 15 | command session, run 2 | 05:08:50 | 05:09:11 | 1 core, 2 GiB | 21 s -> 0.01 (Modal: $0.0010) |
| 16 | live REQ-TECH-89 with the final code: 3 Sandboxes | 05:10:35 | 05:11:40 | 0.25 core, 1 GiB | -> 0.01 |

TOTAL: USD 0.50 (ledger, rounded up per line, CPU and memory at the 3x rate throughout). Modal's own figures: app
`viralfarm-jobs` today CPU $0.1306 + T4 $0.0663 + memory $0.0358 = $0.2327 (billing report, 05:09, before ledger 16),
two builds about $0.004; `billing summary` month metered 0.38002 -> 0.63014 (+$0.250), credits -0.63, billed $0.
Paid work stopped at 05:11:40. Modal's own per-Sandbox figures (tools/modal/costs.mjs) run a little below. Per-Sandbox lines come from the adapter's usage log
(`tmp/modal-adapter/usage.jsonl`, MODAL_USAGE_LOG) priced by a scratch script at the 3x rates.

## Done, with evidence

- Read the brief's files.
- `npm install modal@0.12.0 --save-exact` (root package.json, dependencies); `engines.node` raised to `>=22` (Modal's
  README: "Node 22 or later"). The worker image copies the root lock file, so it now carries the `modal` package too.
- Built (offline, no money): `lib/host/modal.ts` (ModalHost), `lib/host/select.ts` (JOB_HOST), exports in
  `lib/host/index.ts`; host selection in `lib/render/renderer.ts` (2 lines + import) and `lib/commands/index.ts` (1 line +
  import); `tests/helpers/modal-standin.ts`; `tests/req-tech-89.spec.ts` (16 offline tests pass; 3 live tests skipped
  without JOB_HOST_TESTS=modal); `tests/helpers/host-docker.ts` runs the host suites on Modal with JOB_HOST_TESTS=modal
  (no change under Docker); `tools/modal/sandboxes.mjs` (list/terminate ours); `tools/modal/build-image.sh`.
- Images built on Modal (ledger 1, 2): context 44 files, all git-tracked (package.json, package-lock.json, engine/, worker/).

## In the middle of

- Nothing.

## Results, in order

- Live REQ-TECH-89 on Modal: 3 of 3 pass (after fixing my test's file-size figure and matching Modal's lower-case reasons).
  Measured: uid 1001, CapPrm/CapEff/CapBnd/CapAmb all 0, NoNewPrivs 1 (setpriv's --bounding-set=-all works under gVisor);
  Max processes 64, file size 16 MiB, core 0 (prlimit); 200 background sleeps -> "fork: Resource temporarily
  unavailable"; dd of 32 MiB stopped at 16,777,216 bytes; a 3 s limit on a command whose children escaped its group:
  every job sleep gone, root's lease (2 processes) untouched, 4.1 s; lease 30 s not renewed -> the Sandbox ended after
  31.9 s, Modal's reason `failed`, exit 3; the sweep terminated a SIGKILLed owner's Sandbox; after destroy Modal says
  `user_terminated`; Modal's per-Sandbox figure (`sandboxGetStats`) readable on Starter: $0.00040 for the 38 s Sandbox.
- REQ-TECH-41 on Modal, run 1: 11 of 14 pass. Failed: (a) the work folder is not a tmpfs mount (Docker-only by design);
  (b) the job's user could write /home/pwuser; (c) a refused copyOutTo left an empty folder `d` behind (Modal's file
  system lists the folder before its files; the same latent fault is in docker.ts, not touched). Probe (ledger 6): in
  the worker image /ms-playwright (the browser) and /home/pwuser belong to uid 1001; /var/tmp and /run/lock are
  world-writable; Docker hides this with its read-only root. Fixed in modal.ts: `setupScript` (root at start: chown to
  root whatever the job's user owns outside the work folder, /tmp, /dev; o-w on world-writable folders but /tmp and
  /dev/shm) and copyOutTo removes the folders it made when it fails. Offline tests updated (17 pass).
- REQ-TECH-41 on Modal, run 2: 13 of 14 pass; the one left asserts Docker's tmpfs mount and `docker inspect`.
- REQ-TECH-42 on Modal (the block that builds local Docker images left out with -t): 2 of 4 pass (the refusals).
  Run 1 found Modal adding MODAL_*, PIP_*, PYTHONPATH, PYTHONHASHSEED, SOURCE_DATE_EPOCH, SSL_CERT_DIR, UV_* to every
  process: the wrapper now unsets them (a caller's own name kept). Run 2: only HOSTNAME (Docker) / TERM (Modal) differ in
  the name list; past it the test already fails on Docker (Agent SDK files). The other: `docker inspect` only.
- REQ-TECH-43 on Modal: 9 of 22 pass (allow-list refused, output flood, endless fork bomb stopped at its limit, a command's
  escaped children killed in 2.6 s, every copy-out bound but the sparse one). Docker-only assertions (inspect, cgroup
  files, seccomp 2, read-only overlay, tmpfs "No space left", inode limit): 9. Different on Modal: a 4 s lifetime (Modal
  refuses under 10 s: now refused by the adapter as bad-input); the 4 GB sparse file is never made (the 1 GiB file-size
  limit stops `truncate`), so there is nothing to refuse. Findings (probe, ledger 10): `unshare -r` works for the job's
  user (user namespaces open under gVisor: setupScript now writes 0 to max_user_namespaces, best effort, checked by the
  attack file); at its 256 MiB memory limit the job's allocation stalled at 176 MiB and the whole Sandbox stopped
  answering (no OOM kill; the kill and terminate did not take effect; it ended at its 180 s lifetime): kill wait cut to
  10 s and terminate/state calls bounded to 15 s; a 0.5-core limit: cgroup says 50000/100000 but a 2-thread spin measured
  1.93 CPUs (Modal counts physical cores, 2 logical each; its throttle not seen in 3 s).
- host-verify-attacks on Modal (its Docker-image-building test left out): 4 of 5 pass (sparse file: nothing returned,
  the file-size limit; stubborn processes stopped; 200,000 files out in 23 s and a 3 GB flood cut at 16 MiB, control
  plane +63 MiB; a neighbour sees nothing). Fails: `unshare -U` works (writing 0 to max_user_namespaces is not honoured
  under gVisor: that line removed again; recorded as accepted in lib/host/README.md).
- Render through lib/render (JOB_HOST=modal, RENDER_MODE=sandbox-gpu, T4, 8 cores, 16 GiB, 4 browsers, JOB_RENDER_PIDS
  4096): draft ok, 124.0 s of block clock (request to destroy, incl. lib/pipeline's probe), 105 frames 540x960, renderer
  `ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2 NVIDIA 620.70.06)`, 5 blocks; final ok, 331.8 s, 210 frames
  1080x1920, 12 blocks. Yesterday (probe, without the probe stage): 102.7 s and 309.5 s create-to-terminate.
- Command session through lib/commands' `commandSessions` (host chosen by JOB_HOST=modal): 4 ffmpeg/ffprobe commands,
  first 10.6 s (start, set-up, copy-in), then about 3.3 s each; 4 records; files brought back. Run 1 failed on my own
  test command and left its Sandbox up (test fixed: close in `finally`).
- Final live REQ-TECH-89: 19 pass, 2 skipped (the paid ones). App stopped.
- Final checks (no Modal): `npm run typecheck` 0 errors. Docker host suites, one file each: req-tech-41 14/14,
  req-tech-42 6/7 (the known failure: Agent SDK and jose files in the image, as RTM records), req-tech-43 22/22,
  host-verify-attacks 6/6. Offline: req-tech-89 16 passed (5 live skipped), commands-units 14/14, render-tool 24/24,
  host-verify2-tar 11/11.

## Decisions no requirement settles (for Yesh and Jack)

1. Both images built (processor-only for commands and the host suites, GPU for renders). The worker image copies the
   root lock file, so it now carries the `modal` npm package too (no credential shapes in it, scanned).
2. `JOB_CPUS` means physical cores on Modal (2 logical each), logical CPUs on Docker.
3. `MODAL_LEASE_SECONDS` 120 (an orphan lives at most about 125 s); `MODAL_CREATE_RETRIES` 2.
4. A non-empty allow-list is refused on Modal too, though Modal could enforce one (REQ-TECH-90's agent container needs it).
5. A Sandbox ending for an unknown or unreadable reason counts as host-caused (the customer is refunded).
6. Root takes back, at every start, what the image leaves the job's user (about 2 s per start).
7. Accepted: user namespaces inside gVisor; no per-job file count or total disk bound; a job at its memory limit freezes
   its Sandbox, which is then terminated (billed until then, at most its lifetime).
8. Modal's per-Sandbox status and cost come from the npm package's `cpClient` (SandboxGetStatus, SandboxGetStats): not a
   documented API of the 0.x SDK; may change.
9. JOB_RENDER_PIDS 4096 for the render (Chromium's threads count against the job user's process limit): a test value.

## Traps

- `.env` holds other keys: pass ONLY MODAL_TOKEN_ID/SECRET to Modal processes (`tools/modal-probe/with-modal-env.sh`).
- `modal app stop` needs `-y` non-interactively. `modal token info` prints the token id: never run it unfiltered.
- An exec's `timeoutMs` does NOT kill the processes it started (measured 2026-12-04).
