# The job container as a Modal FUNCTION instead of a Sandbox, for hostile code (2026-12-05)

Our own measurement on the owner's Modal account (environment `main`), 2026-12-05 00:15 to 00:45 UTC, under a
USD 1.00 limit. It answers the owner's question: Sandboxes bill CPU and memory at 3x the Function rate; can the job
container (film code and shell commands an AI agent writes from a customer's text) be a Modal Function instead, as
secure as the Sandbox? Yesterday's Sandbox measurement: `modal-probe-2026-12-04.md`. Session record:
`docs/handover/modal-function-probe.md`. Scripts: `tools/modal-probe/`. Raw outputs: `tmp/modal-function-probe/`
(git-ignored).

Modal's pages were read on 2026-12-05 at 00:15 UTC from [llms-full.txt](https://modal.com/llms-full.txt) (Modal's
single-file copy of its docs; each quote names the guide page it sits under) and [modal.com/pricing](https://modal.com/pricing).
These quotes serve this note; they are not `docs/evidence/` entries (only the Source curator adds those).
`docs/evidence/provider-costs.md` §3.4 already holds most of them.

**The answer.** No, not as a drop-in replacement, and for the render it would save nothing.
- A Restricted Function (Modal's name for a Function set up for untrusted code) is as well sealed as the Sandbox for
  the network and for Modal's own API, and on a T4 it ran our worker unchanged (hardware WebGL, same identity).
- But: it cannot return more than 2 MiB (every video must leave through a Volume); it cannot take a second command
  while it runs (the agent's working session becomes one container per command); the hostile code can always read an
  identity token Modal puts into every Function; a container the job crashes is re-run (in a deployed app, "retried
  indefinitely"); `spawn()` does not work; the Function itself can only be defined in Python.
- Money: **Modal bills a GPU Sandbox's CPU and memory at the same list rate as a Function's** (yesterday's bill and
  today's, §5). The 3x applies only to CPU-only Sandboxes. So the render (most of the spend) costs the same either
  way; the saving exists only for CPU-only work, about 4 cents per 10 minutes of a 2-core container.

## 1. What was run

| Step | What | Result |
|---|---|---|
| 1 | CPU Restricted Function from the stored image | **refused**: "We were unable to determine the version of Python installed in the Image provided for the `probe_cpu` Function". Built `viralfarm-worker-gpu-py` = `worker/Dockerfile.gpu` unchanged + `add_python="3.12"` (`build_function_image.py`; 12 s, the Dockerfile layers were cached; same 44-file context as yesterday, checked with `list-context.py`). Then: hostile probes, §2 |
| 1b | Timeout: children as uid 1001 writing a heartbeat to a Volume, Function outlives its 20 s timeout | all children ended at the timeout, §2 |
| 2 | Same with `gpu="T4"` | `block_network` + GPU accepted; hardware WebGL; worker's gpu check passes, §3 |
| 3 | Sample film draft and final in the GPU Function | rendered; returning the video **failed** (2 MiB); done through a Volume, §4 |
| 4 | A working session | from the pages plus step 1's measurements, §6 |
| 5 | Calling a deployed Restricted Function from Node with the npm package `modal` 0.12.0 | works for `remote()`; `spawn()` refused, §7 |

Every Function: `block_network=True`, `restrict_modal_access=True`, `allow_pickle=False`, `single_use_containers=True`,
`cpu=(n, n)`, `memory=(m, m)` (request = hard limit), a `timeout`, `startup_timeout=120`, `min_containers=0`,
`max_containers=1`, `scaledown_window=2` (the smallest allowed: "Must be a positive integer between 2 and 3600",
`Function.autoscaler.update` reference), `retries=0`; ephemeral apps (`modal run`) except step 5 (deployed, then
stopped). The hostile shell scripts were sent as the call's INPUT (as an agent's commands would be) and run twice:
as root, and as uid 1001 through `setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs`.

## 2. The Function against hostile code (CPU, 1 core, 1 GiB; `tmp/modal-function-probe/*-cpu/`, `*-timeout/`)

| Question | Found |
|---|---|
| Isolation | `Linux modal 4.19.0-gvisor`; dmesg "Starting gVisor...". Same runtime as the Sandbox. |
| Network | only `lo`; no route. TCP to 1.1.1.1:443, 8.8.8.8:53, 10.0.0.1, 172.16/17.0.1, 192.168.0.1, 100.64.0.1: `ENETUNREACH`; UDP DNS query to 8.8.8.8 and 1.1.1.1: send `ENETUNREACH`; DNS lookups `EAI_AGAIN`; HTTPS fetch fails; 127.0.0.1:22 refused. Same as root and as 1001. |
| Cloud metadata | 169.254.169.254:80, 169.254.170.2:80 (ECS credentials), [fd00:ec2::254]:80: `ENETUNREACH`; `metadata.google.internal`: no answer. |
| Other containers | no interface but `lo`; no established TCP peer in `/proc/net/tcp*` (Modal's runtime talks over a unix socket, `/run/modal.sock`, `srwxr-xr-x root`). |
| Modal's API from the hostile code | From inside the Function's own Python process (root, Modal's client already loaded): `Function.from_name`, `Dict.from_name` (no create), `App.lookup` of another app, `Dict.ephemeral()`, `Sandbox.list()`, `Volume.from_name`: every one `AuthError: Received :status = '401'`. Same from a root subprocess. As uid 1001 Modal's client does not even load (`/pkg/sitecustomize.py` permission denied). Guide, Restricted Functions: "When `restrict_modal_access` is enabled, the Function cannot - access Modal resources (Queues, Dicts, etc.) - call other Functions - access Modal's internal APIs". |
| Modal credentials visible | Variable NAMES in the Function: `MODAL_IDENTITY_TOKEN`, `MODAL_IDENTITY_TOKEN_FILE`, `MODAL_SERVER_URL` (a `unix:` address), `MODAL_TASK_ID`, `MODAL_IMAGE_ID`, `MODAL_REGION`, `MODAL_CLOUD_PROVIDER`, `MODAL_ENVIRONMENT`, `MODAL_IS_REMOTE`, `MODAL_ALLOW_PICKLE`, `MODAL_CONTAINER_ARGUMENTS_PATH`, plus the image's own. No workspace token, no `~/.modal.toml`. **The identity token**: an OIDC JWT (claim names `sub aud exp iat iss jti workspace_id environment_id environment_name app_id app_name container_id function_id function_name`; values not kept). Guide, Environment variables: "`MODAL_IDENTITY_TOKEN` — An OIDC token encoding the identity of the Modal Function." Guide, OIDC: "Unlike Functions, Sandboxes ... don't receive an identity token by default." The job can be started with `env -i` (measured: only HOME PATH PWD SHLVL _ remain), **but the file `/__modal/identity/token` is `-rw-r--r--` on a read-only mount: root's `chmod` fails ("Read-only file system"), so uid 1001 can always read it** (root lacks CAP_SYS_ADMIN, CapEff `a80415fb`, so it cannot be mounted over). It is only worth something to a service that trusts Modal's OIDC issuer for this workspace (we have none), and the network is closed; but anything the job writes into its output could carry it out. |
| Who it runs as | root, CapEff `00000000a80415fb`, NoNewPrivs 1, Seccomp 0 (Modal's guide: "Modal containers always run as root"). `setpriv` to 1001: CapPrm/CapEff/CapAmb 0. No sudo; `su` asks a password and fails; no set-uid binary found. As 1001, pid 1 and 2 (Modal's runtime) environ and memory are not readable. |
| Writes as uid 1001 | only `/tmp`, `/var/tmp`, `/dev/shm`. Denied: `/`, `/app`, `/app/worker`, `/root`, `/etc`, `/usr/local`, `/opt`, `/run`, `/__modal`, `/mnt`. (Root can write almost everywhere, as in a Sandbox.) |
| Our own code visible | `/root/function_probe.py` (the deployed file) is readable by the job. Guide: "A restricted Modal Function will have read access to its source files in the container". |
| CPU, memory | `nproc` = the limit (1; 4 on the GPU Function); `memory.limit_in_bytes` = 1 GiB (8 GiB on GPU); `free` shows the limit. |
| Memory exhaustion | uid 1001 allocating 1.5 GiB killed the **whole container** (exit 137), and Modal ran the input again: "Input failed after 8 attempts" despite `retries=0`. Guide, Failures and retries, "Container crashes": "For ephemeral Apps, container crashes will be retried until a failure rate is exceeded"; "For deployed Apps, container crashes will be retried indefinitely, so as to not disrupt service. Modal will instead apply a crash-loop backoff". A hostile job can make Modal re-run it (and bill each run) until our caller cancels the call. |
| Processes | `pids.max` max, `ulimit -u` unlimited: 300 `sleep`s started. `prlimit --nproc=64` on the dropped user works (forks refused). |
| Disk | `/` 512G, disk-backed (256 MiB written to /tmp left memory unchanged); `prlimit --fsize=10 MB` works (the file stopped at 10,485,760 bytes). `/dev/shm` shows 374G but **counts against memory** (256 MiB written: used 77 -> 334 MiB). Guide, Resources: "A per-container disk quota that defaults to 512 GiB" and "Increased disk sizes can be requested with the `ephemeral_disk` parameter" (not tested as a smaller limit). |
| One job per container | second call: a fresh container, the first call's marker file absent (`single_use_containers=True`). |
| Timeout ends every child | Function `timeout=20`; three children as uid 1001 (background, `setsid`, `nohup`) writing a heartbeat to a Volume every second; the Function slept 120 s. The call raised `FunctionTimeoutError` ("hit its timeout of 20s") after 24 s; every heartbeat file stopped at function start + 21 s and none advanced in the next 40 s. **Yes, the timeout ends every process.** (Yesterday, a Sandbox `exec` timeout left all three running; only the Sandbox's own lifetime or `terminate()` ends them.) Also seen: the hostile children's files written before the end WERE saved to the Volume (background commits work in a restricted Function). |

## 3. With a GPU (T4, 4 cores, 8 GiB; `tmp/modal-function-probe/2026-12-05T00-27-48-gpu/`)

- **`gpu="T4"` with `block_network=True` and `restrict_modal_access=True`: accepted**; network results identical to §2.
- Tesla T4, driver 620.70.06 (yesterday's Sandbox: the same), `/dev/nvidia3`, `nvidiactl`, `nvidia-uvm`,
  `nvidia-uvm-tools`, all `crw-rw-rw-`, usable by uid 1001.
- `UNMASKED_RENDERER_WEBGL` as uid 1001, Chromium 153.0.8010.12, yesterday's method: `--no-sandbox` only ->
  SwiftShader (software); the worker's flags (`--use-gl=angle --use-angle=gl-egl`) -> `ANGLE (NVIDIA Corporation,
  Tesla T4/PCIe/SSE2, OpenGL ES 3.2)`; the same flags with Chromium's own sandbox on -> NVIDIA too.
- The worker's own one-frame render in gpu mode as uid 1001: exit 0 in 17 s, renderer T4, mode `gpu`, run-time
  identity `viralfarm-worker x64 857e0c08ce278127`, **the same as yesterday's Sandbox** (adding Python does not
  change it), so segments from either could be joined.

## 4. The sample film in the GPU Function, against the Sandbox

Same driver and settings as yesterday (`probe.mjs render`): T4, 8 cores, 16 GiB, 4 browsers, uid 1001, network
blocked, the worker's `syncReport` then `renderFilm` with lib/render's draft/final settings.

**Getting the file out.** Returning the 3.9 MB draft as bytes **failed after the render had run** (and been paid
for): output over 2 MiB goes to Modal's blob store (`blob_utils.format_blob_data`: `len(data) >
max_object_size_bytes` -> `BlobCreate`), and a restricted Function may not call that: `AuthError: Received :status =
'401'`. Generators (to send chunks) are not allowed with `allow_pickle=False` (guide: "Web endpoints, generators and
batched functions aren't supported"). Inputs over 2 MiB do work (3 MiB arrived, measured twice). So the video went
through a **Volume**, mounted per call at a per-job sub-path (`render.with_options(volumes={"/out":
vol.with_mount_options(sub_path="/jobs/<job>")})`): the job sees only its own folder. An explicit `vol.commit()`
inside is refused (401), but Modal's commit at container shutdown made the file visible outside, at full size, 2.8 s
after the call returned (both renders); then read with the Python client and checked by SHA-256.

| | Function, today | Sandbox, yesterday |
|---|---|---|
| Draft (540x960, 15 fps, 105 frames) | driver 105.5 s = sync 42.4 + render 62.9; in the Function 105.6 s; `.remote()` to result 111.9 s | driver 97.9 s = 39.2 + 58.4; create to terminate 102.7 s |
| Final (1080x1920, 30 fps, 210 frames) | driver 328.2 s = 189.1 + 138.9; in the Function 328.5 s; `.remote()` to result 334.5 s | driver 304.7 s = 177.1 + 127.4; 309.5 s |
| Card peak / busy | draft 2,170 MiB / 7.2 %; final 3,002 MiB / 6.8 % | 2,316 MiB / 8.6 %; 3,023 MiB / 6.9 % |
| Getting the file out | Volume: visible 2.8 s after return; download 1.4 s (3,872,080 B), 2.1 s (15,471,769 B) | exec `cat` stream: 0.4 s, 1.1 s |
| File check (ffprobe and `ffmpeg -xerror` here) | draft h264 540x960 15/1, 105 frames, 7.000 s, aac 7.000 s; final h264 1080x1920 30/1, 210 frames, 7.000 s; both decode cleanly; a frame at 3 s shows the figure, buildings and lettering | same |
| **Billed by Modal** (`billing report`, per app) | draft **$0.03197** (T4 110 s $0.0165, CPU 882.6 core-s $0.01156, memory 1,761.8 GiB-s $0.00391); final **$0.09708** (T4 334 s $0.0501, CPU $0.03511, memory $0.01188) | draft about **$0.0298**, final about **$0.0899** (102.7 s and 309.5 s x $0.00029032; the bill is per app, not per sandbox, see §5) |
| Rates the bill shows | T4 $0.000150/s; CPU $0.0000131 per core-s; memory $0.00000222 per GiB-s (the list rates: 882.6 core-s = 8 x 110.3 s) | the same three (yesterday's settled bill fits only this, within 2 %) |

Both clocks include start-up and copy-out but not lib/pipeline's page probe. The Function was 8 % slower in every
stage (sync and render alike), which points at a slower host CPU today rather than at the Function; one run each,
so not conclusive. **Per second the two cost the same; the Function cost 7-8 % more only because it ran longer.**
Many PNG frames: a Volume (guide: "Volumes work best when they contain less than 50,000 files"; v1 hard limit
"500,000 inodes"; "There is no limit on the number of files in Volumes v2"). A 60 MB video: Volume (bytes cannot be
returned; the guide's gRPC limit is "currently 100MB" and payloads over 2 MiB are "kept in Modal's centralized US
storage", Data residency guide).

## 5. Money

**Rates** (modal.com/pricing, "Per second"): T4 "$0.000150 / sec"; Function "CPU $0.0000131 / core / sec",
"Memory $0.00000222 / GiB / sec"; Sandbox "Sandboxes are billed at non-preemptible rates of 3x list price": "CPU
(non-preemptible) $0.00003942 / core / sec", "Memory (non-preemptible) $0.00000667 / GiB / sec", "GPU See standard
pricing". FAQ: "Modal Functions are subject to preemption by default ... CPU Sandboxes, on the other hand, are not
subject to preemption. On Modal, a 3x multiplier is applied to the CPU and Memory list price for non-preemptible
resources." What Modal actually billed (`modal billing report --show-resources`, per app):
- **Today's Functions**: every app's CPU and memory divide exactly by the list rates (e.g. final: 2,679.9 core-s =
  8 x 335 s; 5,349.4 GiB-s = 16 x 334 s; T4 334 s).
- **Yesterday's Sandboxes** (settled, hourly report): app total T4 $0.0681, CPU $0.0995, memory $0.0336. GPU sandboxes
  3,564 core-s and 7,128 GiB-s, CPU-only sandbox 1,392 core-s and 2,784 GiB-s. GPU at list + CPU-only at 3x gives CPU
  $0.1016, memory $0.0344 (2 % above the bill: our durations include client overhead); all at 3x would be $0.195;
  all at list $0.065. So **a GPU Sandbox's CPU and memory are billed at the list rate, like a Function's**; the 3x
  hits CPU-only Sandboxes. No page says this in so many words (`provider-costs.md` §3.4); it is what two bills show.

**One 60-second film, draft plus final** (assumptions: T4, 8 cores, 16 GiB, 4 browsers; time grows in proportion to
frames from the 7-second sample; a 60 s film's sync check with more cuts not measured): both at $0.00029032/s.
- Function (today's times, 110 + 334 s per 7 s): 3,806 s -> **about $1.10**.
- Sandbox as billed (yesterday's, 102.7 + 309.5 s): 3,533 s -> **about $1.03**.
- Sandbox if the rate card's 3x ever applied to GPU Sandboxes: $0.00057208/s -> about $2.02.
- Not a GPU question: a CPU-only (software) draft, yesterday 170 s at 8 cores in a Sandbox ($0.073); the same time in
  a Function would be $0.024 (3x less). Not measured in a Function.

**Ten minutes of a CPU-only command container** (2 cores, 4 GiB):
- Sandbox, billed create to terminate, idle included: 600 x (2 x 0.00003942 + 4 x 0.00000667) = **$0.063**.
- A Function container alive the same 600 s (e.g. one kept per job by `scaledown_window`): **$0.021**.
- The only shape a Restricted Function allows (one single-use call per command, §6): billed only while each
  container lives. Measured in step 5: nine calls billed about 28 container-seconds in all (about 3 s each) but took
  6.1-9.6 s each from the caller. Forty 5-second commands: about 40 x 8 s = 320 s billed -> $0.011, but about 5 extra
  minutes of the agent waiting for cold starts, and the project's files loaded 40 times.
- So the saving is about 4 cents per 10 minutes (about 25 cents an hour) of agent session.

**This task's spend.** Ledger (worst case per run, CPU and memory priced at 3x, rounded up per line): **$0.44**
(`docs/handover/modal-function-probe.md`). Modal's own `billing report --for today` at 00:42 UTC: **$0.174** (draft
lost to the 2 MiB refusal $0.0302, draft $0.0320, final $0.0971, GPU check $0.0128, CPU runs and the build under
$0.003 together; by resource T4 $0.0912, CPU $0.0623, memory $0.0209), unchanged at 00:46. `billing summary` at
00:46 (month): metered $0.380 = yesterday's $0.200 + today's (ephemeral apps $0.1759, the deployed TypeScript target
$0.0001); credits -$0.38; **billed $0.00**. (A summary read at 00:42 said $0.43 before settling to $0.38.) The ledger
is above Modal's figure on purpose: it priced every second at the 3x CPU and memory rate and rounded each line up.

## 6. A working session: many commands over minutes, files loaded once

| Need | Sandbox | Restricted Function |
|---|---|---|
| Another command while it runs | `exec()` any number of times (measured yesterday) | **no channel**: the network is closed and Queues/Dicts/other Functions are refused (measured 401). Each command is a new call. Guide's own table: Restricted Function "Stateless", "Quick, isolated code execution"; Sandbox "Stateful", "Interactive development, long-running sessions". |
| Files loaded once | in the Sandbox's own disk for its life; filesystem API in the JS SDK (`writeBytes`, `readBytes`, ...) | a Volume mounted per job (`sub_path`); written by the job and committed at shutdown (measured), explicit `commit()` refused (401, measured); `reload()` is also a Modal call (not tested). Volumes: "$0.09 / GiB / mo", "includes 1 TiB / mo free" (pricing). The JS SDK 0.12.0 `Volume` has only `withMountOptions` and `closeEphemeral`: **no file reading or writing from TypeScript**; the Python client or the CLI is needed. |
| Same container across commands | yes | not with `single_use_containers`; a Cls parametrized by job id keeps a container per job warm for `scaledown_window` (billed while idle), but the guide warns "there is a limit on the number of distinct instances each Function can have, so this approach is only suited for partitioning schemes with relatively low cardinality". Servers with sticky sessions exist but take neither `block_network` nor `restrict_modal_access` (`@app.server` reference). |
| Idle between commands | billed until `terminate()`, `timeout` or `idle_timeout` | billed from container start to shutdown (+ `scaledown_window`, 2 s minimum); nothing between single-use calls |
| Start per command | none after the first (`exec`: 1.6-2.8 s first, then immediate) | a cold start per call: 6.1-9.6 s from the caller (job image, 0.25 core), about 6 s on the GPU render |

## 7. From TypeScript (npm `modal` 0.12.0, Node 22; `call_function.mjs`, `tmp/modal-function-probe/*-ts/calls.log`)

The Function must be written and deployed in Python (guide, JS and Go SDKs: "We're working towards feature parity with the main Modal Python SDK, although defining Modal Functions will likely
remain exclusive to Python"); calling works. `functions.fromName("viralfarm-function-ts-probe", "echo")` 594 ms.
First `remote()` 8.2 s, second 9.6 s (each a new single-use container of the 2.5 GB job image at 0.25 core).
Passed and returned through CBOR (the only format the JS client speaks: "PICKLE output format is not supported -
remote function must return CBOR format" in its source): string, integer, float, boolean, null, nested arrays and
objects, `Uint8Array` (arrives as Python `bytes`, comes back as a Node `Buffer`); 2**40 arrives as a float; `Date`
arrives as `datetime` and comes back as an ISO string; `undefined` arrives as `undefined_type` and is dropped on the
way back; `Map` arrives as a dict; `BigInt` is refused by the client ("Do not know how to serialize a BigInt"). A
3 MiB `Uint8Array` input arrived (7.2 s). A bad keyword: `RemoteError` carrying the Python `TypeError`.
**`spawn()` then `get()`: `RemoteError: AuthError("Received :status = '401'")`**: a spawned call's result is stored
in Modal's blob store, which a restricted Function may not use, so only the synchronous `remote()` works.
`withOptions({ volumes: { "/out": vol.withMountOptions({ subPath }) } })` exists in the typings (not called here).

## 8. Sandbox against Restricted Function, property by property

M = measured (today for the Function, yesterday for the Sandbox unless noted), P = Modal's page, quoted above, N = not found / not tested.

| Property | Sandbox | Restricted Function |
|---|---|---|
| Uses the stored worker image | yes (M) | **no**: needs Python; a rebuilt image with `add_python` (M) |
| Runtime | gVisor (M); VM option, "GPU Sandboxes are only supported with `runtime="gvisor"`" (P) | gVisor (M) |
| Network closed | yes, `blockNetwork` (M) | yes, `block_network` (M); allow-lists for Functions: N |
| Network closed with a GPU | accepted (M) | accepted (M) |
| Metadata addresses | N (only `lo` seen, M) | unreachable (M) |
| Modal API from inside | not tested; "not authorized to access other resources in your Modal workspace" (P, evidence file) | refused, 401 for every call (M) |
| Modal credential in the box | no identity token by default (P) | **OIDC identity token readable by the job, cannot be hidden** (M) |
| Our own source readable | no (only the image) | yes (M, P) |
| Root, drop to uid 1001 | root; drop works, caps 0 (M) | same (M) |
| Hardware WebGL, worker gpu check | yes (M) | yes, same identity (M) |
| CPU and memory limits | yes (M) | yes (M); exceeding memory kills the whole container (M) |
| Process, file-size limits | none from Modal (M); `prlimit` N | none from Modal; `prlimit` works as 1001 (M) |
| `/dev/shm` | 377G shown (M) | 374G shown, counts against memory (M) |
| A timeout ends every child | exec timeout: **no** (M); lifetime/terminate: yes (P) | **yes** (M) |
| After a crash | the Sandbox finishes (P: "or an out-of-memory condition occurred") | **re-run**: 8 attempts seen (ephemeral); deployed "retried indefinitely" (P) |
| One job per container | by construction | `single_use_containers` (M) |
| Output size | any (15.5 MB streamed, M) | **2 MiB**; larger only through a Volume (M) |
| Input size | stdin / file API | 3 MiB OK (M) |
| Asynchronous call | n/a | `spawn()` refused (M) |
| Many commands in one container | yes (M) | no (P, M) |
| Start | 0.5-0.9 s create, 1.6-2.8 s first exec (M) | 6-10 s per call (M) |
| Defined from TypeScript | yes (M) | no, Python; called from TypeScript (M) |
| Preemption | GPU Sandboxes yes, CPU no (P) | yes; GPU Functions cannot opt out (P) |
| CPU/memory rate, GPU work | list (bill, M) | list (bill, M) |
| CPU/memory rate, CPU-only work | 3x (bill, M) | list (bill, M) |
| Idle billing | create to terminate | container start to shutdown + `scaledown_window` |

## 9. Recommendation

**Keep the Sandbox as the job container.** For the GPU render, where the money goes, a Function saves nothing (same
billed rates; here it cost 7-8 % more by running longer), and it would cost us: a second image with Python, every
video through a Volume we must read with Python (no TypeScript API), no `spawn()`, crash re-runs we must cancel
ourselves, and an identity token the hostile code can read. For the agent's working session the Function's shape is
wrong: no second command in a running call, a 6-10 s cold start per command, files reloaded each time. The saving
there is about 25 cents per hour of a 2-core session.

Where a Restricted Function could earn its place later: a **CPU-only, single-shot** step with a small result (e.g. a
software render or an ffmpeg join writing to a per-job Volume sub-path), at a third of the Sandbox's CPU and memory
price. The cheaper lever for the render is fewer cores per GPU Sandbox (the card was 7-9 % busy in every run).

What would be lost by moving to a Function: the process interface (exec, stdin, file API), outputs over 2 MiB,
`spawn()`, definition from TypeScript, the one-image setup, Sandbox-style behaviour on crash (finish, not re-run),
and the absence of a Modal-issued token inside the box. What would be gained: a timeout that really ends every child,
and CPU-only work at a third of the price.

## 10. Not checked

- The Sandbox side of today's hostile checks (Modal API from inside, metadata addresses, `prlimit`, writes as 1001):
  only yesterday's subset was measured.
- A software (CPU-only) render inside a Function; fewer cores per T4; two GPUs at once.
- Crash re-runs in a DEPLOYED app (only an ephemeral one was seen; the page says "indefinitely"); cancelling them.
- Whether hostile root code can do more through `/run/modal.sock` than the API calls tried (all 401), e.g. interfere
  with its own input or output.
- `ephemeral_disk` as a smaller disk limit; `include_source=False`; `Volume.reload()` in a restricted Function;
  Volumes v2; egress metering of Volume reads; a 60 MB file through a Volume (15.5 MB measured).
- What the identity token's `exp` allows (values were not kept); preemption of a GPU Function mid-render.
- The Function in another region, under load, or after its image has gone unused for days.

## Scripts (`tools/modal-probe/`)

- `function_probe.py`: the Restricted Functions and the steps (`modal run ... --step cpu|timeout|io|gpu|draft|final
  --spend-limit USD`); refuses without `--spend-limit` or when the step's worst case is over it; ephemeral app, so
  Modal stops it when the command ends; the render's job folder on the Volume is removed after download.
- `build_function_image.py --spend-limit USD`: builds `worker/Dockerfile.gpu` with `add_python="3.12"` and publishes
  `viralfarm-worker-gpu-py`.
- `function_ts_target.py` + `call_function.mjs --spend-limit USD`: the deployed `echo` Function and its Node caller;
  deploy, call, then `modal app stop -y viralfarm-function-ts-probe` (the header says so).
- All run through `with-modal-env.sh` (only Modal's two token variables reach Modal).
