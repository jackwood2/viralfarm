# Handover: can the job container be a Modal FUNCTION instead of a Sandbox? (2026-12-05)

Status: DONE (Implementer), 2026-12-05 00:47 UTC. Uncommitted. Results: `docs/research/modal-function-probe-2026-12-05.md`.

## The task (stands alone)

The owner's question: Sandboxes bill CPU and memory at 3x the Function rate. Can the job container be a Modal
Function instead, as secure as the Sandbox, for running HOSTILE code (film code and shell commands an AI agent wrote
from a customer's text)? Measure in order, stop at the first that cannot be done:
1. CPU Function from the stored image `viralfarm-worker-gpu`, `block_network=True`, `restrict_modal_access=True`, CPU
   and memory limits, timeout, one input per container: hostile probes (network, metadata, Modal API/credentials,
   writes, uid, uid 1001 drop, gVisor, limits, does a timeout kill children).
2. Same with `gpu="T4"`: block_network accepted with a GPU? hardware WebGL? worker's gpu check as uid 1001.
3. Sample film draft in the Function, result out, ffprobe locally, time and billed cost vs yesterday's Sandbox.
4. Working session (many commands, files loaded once): what a Function offers vs Sandbox exec; idle billing.
5. Calling the Function from TypeScript (npm `modal`, scratch under tmp/): what passes, cold start.
6. Research note + reusable scripts in `tools/modal-probe/` (refuse without `--spend-limit`, always stop).
Money: HARD LIMIT USD 1.00, stop paid work at USD 0.80. Allowed files: `tools/modal-probe/`, `docs/research/`, this
file, scratch under `tmp/`. Token only via `tools/modal-probe/with-modal-env.sh`. No commits.

## What exists on Modal right now (keep TRUE at all times)

Checked 00:46 UTC 2026-12-05: `modal container list --json` -> `[]`; `modal volume list --json` -> `[]`;
`modal app list`: 17 apps, every one `stopped` with 0 tasks.
- Named Image `viralfarm-worker-gpu:latest` = `im-BU7XnK0BbqexYZlhM3kX6e` (yesterday's; Sandbox image; kept).
- Named Image `viralfarm-worker-gpu-py:latest` = `im-VZDKy50LWGwcl6nCgtcl4x` (THIS TASK, 00:22 UTC): the same
  Dockerfile + `add_python="3.12"` (a Function needs Python). Not running; no storage price found. KEPT for a
  Function adapter; delete with `$W $M image names delete viralfarm-worker-gpu-py`.
- Stopped apps of this task: `viralfarm-function-probe` (ephemeral, one per `modal run`), `modal-image-build`
  (ephemeral build), `viralfarm-function-ts-probe` (ap-8OnqX9qlyW2OtQ3PLPuvWE, deployed 00:40:38, stopped 00:41:47).
- Volume `viralfarm-fn-probe-vol`: DELETED (00:43; re-created by two refused test runs and deleted again by the
  script itself at 00:46; `function_probe.py` now always deletes it at the end).
- No sandbox, container, volume, secret, schedule or web endpoint.

How to check (repository root; W=tools/modal-probe/with-modal-env.sh, M=tmp/modal-venv/bin/modal):
`$W $M app list`, `$W $M container list --json`, `$W $M volume list`, `$W $M billing report --for today --show-resources`.
How to remove: `$W $M app stop -y <app-id-or-name>`; `$W $M container stop <id>`; `$W $M volume delete <name>`.

## Money

Account figure before anything (00:15 UTC): `modal billing summary --json`: metered_cost 0.20002424 this month
(yesterday's probe), credits -0.20, billed_cost 0.

| # | What | Start (UTC) | End (UTC) | Resources | Cost (ledger, worst case, rounded up) |
|---|---|---|---|---|---|
| 1 | step 1 first try: refused by Modal before any container ("unable to determine the version of Python") | 00:21:11 | 00:21:19 | none started | 0.00 |
| 2 | image build `viralfarm-worker-gpu-py` (Dockerfile layers cached; only Python added) | 00:22:05 | 00:22:17 | Modal's builder, 6.3 s build | 0.01 (rounded up; yesterday's full build cost 0.0017) |
| 3 | step 1, CPU Function: call 1 (42.3 s wall incl. start) + call 2 (OOM-killed, Modal ran the input 8 times, 28.7 s wall) | 00:22:34 | 00:23:46 | 1 core, 1 GiB, no GPU | at most 72 s x 1 x (3 x 0.0000131 + 0.0000067) = 0.0033 -> 0.01 |
| 4 | step 1 again (fixed uid-1001 API test, token-file check), call 1 only (`--no-oom`) | 00:24:51 | 00:25:44 | 1 core, 1 GiB | 53 s x 0.0000461 = 0.0025 -> 0.01 |
| 5 | timeout step: 0.5 core, 512 MiB, timeout 20 s, Volume mounted | 00:26:05 | 00:27:14 | 0.5 core, 0.5 GiB | ~30 s x 0.0000231 = 0.0007 -> 0.01 |
| 6 | step 2, GPU Function (one call) | 00:27:46 | 00:29:00 | T4, 4 cores, 8 GiB | 74 s x 0.000361 = 0.0267 -> 0.03 |
| 7 | step 3 draft, first try: failed in 0.9 s (my bug: the job's env lacked the image's PLAYWRIGHT_BROWSERS_PATH) | 00:29:18 | 00:29:31 | T4, 8 cores, 16 GiB | 13 s x 0.000572 = 0.0074 -> 0.01 |
| 8 | step 3 draft, second try: rendered (~106 s) but the 3.9 MB return FAILED (see below) | 00:29:41 | 00:31:32 | T4, 8 cores, 16 GiB | 111 s x 0.000572 = 0.0635 -> 0.07 |
| 9 | io step: two calls, 0.25 core, 512 MiB | 00:32:43 | 00:33:04 | 0.25 core, 0.5 GiB | ~20 s -> 0.01 |
| 10 | step 3 draft via Volume | 00:33:12 | 00:35:11 | T4, 8 cores, 16 GiB | 119 s x 0.000572 = 0.0681 -> 0.07 |
| 11 | step 3 final via Volume | 00:35:44 | 00:41:26 | T4, 8 cores, 16 GiB | 342 s x 0.000572 = 0.1956 -> 0.20 |
| 12 | step 5: deploy `viralfarm-function-ts-probe`, 9 calls from Node (one cold container each), app stopped 00:41:47 | 00:40:38 | 00:41:47 | 0.25 core, 0.5 GiB | ~70 s x 0.0000132 = 0.0009 -> 0.01 |

TOTAL: USD 0.44 (ledger, rounded up per line). Paid work finished at 00:41:47. After that only free calls (refused
runs that start no container: two at 00:45-00:46, each an ephemeral app stopped at once).

Modal's own figures, 00:46 UTC: `billing report --for today --show-resources`: $0.1743 (T4 0.0912, CPU 0.0623, memory
0.0209; per app: final 0.0971, draft 0.0320, draft lost to the 2 MiB refusal 0.0302, GPU check 0.0128, the rest under
0.003). `billing summary`: month metered $0.380 (yesterday 0.200 + today 0.176), credits -0.38, billed $0.00. Saved in
`tmp/modal-function-probe/billing-today-2.json` and `billing-2026-12-04-hourly.json`.

## Done, with evidence

- A Function CANNOT use the Sandbox image `viralfarm-worker-gpu` as is: Modal refused at app start: "We were unable
  to determine the version of Python installed in the Image provided for the `probe_cpu` Function". Fix: build the
  same Dockerfile with `add_python="3.12"` (`tools/modal-probe/build_function_image.py`), published as
  `viralfarm-worker-gpu-py`. 6.3 s (cached layers), context = the same 44 files (list-context.py checked).

- Step 1 call 1 (CPU Restricted Function, `tmp/modal-function-probe/2026-12-05T00-22-34-cpu/`): gVisor
  (`4.19.0-gvisor`, dmesg "Starting gVisor..."); root with CapEff a80415fb, NoNewPrivs 1; setpriv to 1001 -> caps 0.
  Network: only `lo`, every TCP/UDP to public, private, metadata (169.254.169.254, 169.254.170.2, fd00:ec2::254)
  ENETUNREACH; DNS EAI_AGAIN; no established TCP peers visible. Modal API from inside the Function's own process
  (root): every call (Function/Dict/App lookup, ephemeral Dict, Sandbox list, Volume lookup) -> `AuthError: Received
  :status = '401'`. Credentials: env has `MODAL_IDENTITY_TOKEN` + `MODAL_IDENTITY_TOKEN_FILE` (OIDC JWT; claim names
  sub aud exp iat iss jti workspace_id environment_id environment_name app_id app_name container_id function_id
  function_name), `MODAL_SERVER_URL`, `MODAL_TASK_ID`; no token/secret variable otherwise; no ~/.modal.toml. uid 1001
  can read the token FILE (and the env var if inherited); cannot read pid 1/2 environ or memory. `/run/modal.sock`
  (root-only write). Writes as 1001: only /tmp, /var/tmp, /dev/shm; root can write almost everywhere (as in a
  Sandbox). Our source `/root/function_probe.py` readable. Limits: 1 core (nproc 1), memory.limit_in_bytes 1 GiB,
  pids.max max, ulimit -u unlimited (300 sleeps started); prlimit --nproc 64 and --fsize 10 MB WORK as 1001; / is
  512G disk-backed (256 MiB in /tmp did not use memory); /dev/shm 374G but counts against memory (256 MiB -> used 334).
  Single use: call 2 got a fresh container (no marker).
- Step 1 call 2: uid 1001 allocating 1.5 GiB past the 1 GiB limit killed the WHOLE container (exit 137) and Modal
  re-ran the input: "Input failed after 8 attempts" although `retries=0`.

- Step 1 rerun (`tmp/modal-function-probe/2026-12-05T00-24-54-cpu/`): Modal's client from a root SUBPROCESS: 401 as
  well; as uid 1001 the client cannot even load (`/pkg/sitecustomize.py` permission denied). `MODAL_SERVER_URL` is a
  `unix:` socket (`/run/modal.sock`, root-only). The OIDC token file is `/__modal/identity/token`, `-rw-r--r--` on a
  READ-ONLY mount: root's `chmod` fails ("Read-only file system"), so uid 1001 can always read it (no CAP_SYS_ADMIN
  to mount over it). `env -i` gives the job a clean environment (HOME PATH PWD SHLVL _).

- Timeout step (`tmp/modal-function-probe/*-timeout/probe.log`): the Function started three children as uid 1001
  (background, `setsid`, `nohup`) writing a heartbeat to the Volume each second, then slept past its 20 s timeout.
  The call raised `FunctionTimeoutError` after 24.0 s ("hit its timeout of 20s"); every heartbeat file stopped at the
  same second (22 lines, function start + 21 s) and never advanced in the next 40 s: the timeout ended every child
  (the container went), unlike a Sandbox exec timeout (yesterday: children kept running). The heartbeats written
  before the end WERE committed to the Volume: a restricted Function's hostile code can persist files in a mounted
  Volume (background commits work with `restrict_modal_access`). `modal container list` empty right after.

- Step 2 DONE (`tmp/modal-function-probe/2026-12-05T00-27-48-gpu/`): `gpu="T4"` together with `block_network=True`
  and `restrict_modal_access=True` ACCEPTED (Modal created the Function, ran it). Same network result as CPU (all
  ENETUNREACH / EAI_AGAIN). Tesla T4, driver 620.70.06 (same as yesterday's Sandbox), `/dev/nvidia3`, nvidiactl,
  nvidia-uvm(-tools), all 0666, rw as uid 1001. Renderers as uid 1001: `--no-sandbox` only -> SwiftShader;
  gl-egl (ENGINE_BROWSER=gpu) -> `ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)`; gl-egl with
  Chromium's own sandbox -> NVIDIA too. Worker's own one-frame gpu check as uid 1001: exit 0 in 17 s, mode gpu,
  renderer T4, identity `viralfarm-worker x64 857e0c08ce278127` = yesterday's Sandbox identity (added Python does
  not change it: segments from Function and Sandbox would join). 61.4 s from `.remote()` to result.

- Step 3 FINDING: a Restricted Function CANNOT RETURN MORE THAN 2 MiB. Output over Modal's inline limit goes to
  Modal's blob store (`format_blob_data`: `len(data) > max_object_size_bytes` -> `blob_upload` -> `stub.BlobCreate`),
  and that API call is refused: `modal.exception.AuthError: Received :status = '401'` (logs of
  ap-sWGhXpL9BHQ3CniowHlxSR, 00:31:30). The render's ~106 s were paid for and the video lost. Generators (to stream
  chunks) are not allowed with `allow_pickle=False` (guide). So the video must leave through a Volume. Changed the
  render to write into a per-job Volume sub-path (`with_options(volumes={"/out": vol.with_mount_options(sub_path=...)})`).

- io step: inputs of 1 MiB and 3 MiB both reached the restricted Function (9.0 s and 8.4 s per call, each a fresh
  container); a 1 MiB reply came back. So only OUTPUTS over 2 MiB are refused; inputs over 2 MiB work.

- Step 3 draft DONE (`tmp/modal-function-probe/2026-12-05T00-33-14-draft/`): T4, 8 cores, 16 GiB, 4 browsers, uid
  1001, network blocked. `.remote()` to result 111.9 s; in the Function 105.6 s; driver 105.5 s = syncReport 42.4 +
  renderFilm 62.9 (Sandbox yesterday: driver 97.9 = 39.2 + 58.4; create-to-terminate 102.7 s). Card peak 2170 MiB,
  busy 7.2 %. Renderer T4, mode gpu, identity 857e0c08ce278127. Out: copied to the Volume sub-path in 0.01 s;
  explicit `vol.commit()` -> 401 (restricted), but Modal's commit at container shutdown made the file visible
  outside, full size, 2.8 s after the call returned; downloaded 3,872,080 bytes in 1.4 s, sha256 matches; job folder
  removed. ffprobe locally: h264 540x960 15/1, 105 frames, 7.000 s, aac 7.000 s; `ffmpeg -xerror` decodes cleanly; a
  frame at 3 s shows the figure, buildings, lettering.

- Step 4 from the pages (no paid test needed): a restricted Function has NO channel for new commands during a call
  (network blocked; Queues/Dicts refused: measured 401), so "many commands in one container" means one call per
  command. Options: (a) single-use calls, each a fresh container (8-9 s per call measured with the job image at 0.25
  core), project files on a Volume mounted per job (`with_mount_options(sub_path=...)`); (b) a Cls parametrized by job
  id keeps a container per job warm for `scaledown_window` (billed while idle; guide: "limit on the number of distinct
  instances ... only suited for ... low cardinality"; reuse = state carried between commands of the SAME job only).
  Volume: explicit `commit()` refused in a restricted Function (401, measured), background commits and the commit at
  shutdown work (measured); `reload()` is also a Modal call (not tested). Servers (sticky sessions) have no
  `block_network`/`restrict_modal_access` parameters. JS SDK 0.12.0 `Volume`: only `withMountOptions` and
  `closeEphemeral` (no file read/write from TypeScript). Sandbox: exec + filesystem API, idle timeout, billed
  create-to-terminate incl. idle.
- Crash re-runs (guide, "Container crashes"): "For deployed Apps, container crashes will be retried indefinitely ...
  Modal will instead apply a crash-loop backoff"; ephemeral apps "until a failure rate is exceeded" (we saw 8 attempts).
  `retries=0` does not stop this. A hostile job that OOM-kills its container is re-run and billed until the caller
  cancels.

- Step 3 final DONE (`tmp/modal-function-probe/2026-12-05T00-35-45-final/`): `.remote()` to result 334.5 s; in the
  Function 328.5 s; driver 328.2 = syncReport 189.1 + renderFilm 138.9 (Sandbox yesterday: 304.7 = 177.1 + 127.4;
  sandbox 309.5 s). Card peak 3002 MiB, busy 6.8 %. Volume: visible outside 2.8 s after return; 15,471,769 bytes
  downloaded in 2.1 s, sha256 matches. ffprobe: h264 1080x1920 30/1, 210 frames, 7.000 s, aac 7.000 s; decodes cleanly.
- Step 5 DONE (`tmp/modal-function-probe/*-ts/calls.log`): `modal` npm 0.12.0 from Node 22: `functions.fromName`
  594 ms; first call 8.2 s, second 9.6 s (each a fresh single-use container of the job image, 0.25 core); a mixed
  object (str, int, float, bool, null, nested list/dict, Uint8Array) arrives as the Python types and comes back
  (bytes come back as a Node Buffer; 2**40 arrives as float); Date -> datetime and back as an ISO string; undefined ->
  `undefined_type`, dropped on return; Map -> dict; BigInt -> client TypeError; 3 MiB Uint8Array input OK (7.2 s);
  a bad keyword -> `RemoteError` with the Python TypeError text. `spawn()` + `get()` -> `RemoteError:
  AuthError("Received :status = '401'")`: a restricted Function's spawned call cannot store its result (spawned
  outputs go to Modal's blob store), so only `remote()` works.

## In the middle of

- Nothing. Research note written; scripts in `tools/modal-probe/` (`function_probe.py`, `build_function_image.py`,
  `function_ts_target.py`, `call_function.mjs`).

## Commands that worked (repository root)

- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/python tools/modal-probe/build_function_image.py --spend-limit 0.02`
- `tools/modal-probe/with-modal-env.sh env MODAL_ALLOW_PICKLE=0 tmp/modal-venv/bin/modal run tools/modal-probe/function_probe.py --step cpu --spend-limit 0.05 [--no-oom]`
  (`--step timeout --spend-limit 0.02`, `io 0.02`, `gpu 0.20`, `draft 0.30`, `final 0.40`)
- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal deploy tools/modal-probe/function_ts_target.py`, then
  `tools/modal-probe/with-modal-env.sh node tools/modal-probe/call_function.mjs --spend-limit 0.02`, then
  `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal app stop -y viralfarm-function-ts-probe`
- `tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal app logs <app-id> --timestamps --tail 300` (a
  Function's traceback when the caller only sees "Remote error")

## Traps (from yesterday, still true)

- `.env` holds other keys: pass ONLY the two MODAL_ variables (`with-modal-env.sh`).
- `modal token info` prints the token ID: never unfiltered.
- `modal app stop` needs `-y` non-interactively.
- A Function's output over 2 MiB is LOST after the work is paid for (restricted: 401 at blob upload): write to a Volume.
- An OOM in a Function re-runs the input (8 times seen; deployed apps: indefinitely): never test memory exhaustion in
  a deployed app without a caller-side deadline and cancel.
- `modal run` creates the app's Volumes before the entrypoint can refuse; the script deletes the Volume in `finally`.
- Don't replace a job's whole environment: the image's `PLAYWRIGHT_BROWSERS_PATH` is needed (drop only `MODAL_*`).
