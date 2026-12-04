# The worker on Modal: hardware WebGL in a GPU Sandbox, start times, render times (2026-12-04)

Our own measurement on the owner's Modal account (Starter, environment `main`), made on 2026-12-04 between 23:19
and 23:40 UTC, under a USD 3.00 limit. Third-party facts come from `docs/evidence/modal-sandboxes.md` or from
Modal's own current documentation and CLI, quoted below with where they were read. Scripts: `tools/modal-probe/`.
Session record: `docs/handover/modal-probe.md`. Raw outputs were kept under `tmp/modal-probe/` (git-ignored).

**The answer.** Yes: a Modal GPU Sandbox (T4, gVisor) with the network blocked gives headless Chromium real
hardware WebGL with the worker's own flags (`ENGINE_BROWSER=gpu`: `--use-gl=angle --use-angle=gl-egl`):
`ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)`, as root and as a user without rights it switches
to, with nothing added to the image. The worker image built on Modal from `worker/Dockerfile.gpu` unchanged.

## 1. Account and tools

| Fact | Command | Result |
|---|---|---|
| The token works | `with-modal-env.sh modal token info` (the `Token:` line, the token's ID, not kept) | a token named for the project, one workspace, its user; created 2026-12-04 23:12 GMT |
| Environments | `modal environment list` | one, `main` |
| Apps and containers before | `modal app list`, `modal container list` | none |
| Spend before | `modal billing summary --json` | `metered_cost` 0, `billed_cost` 0 (this month) |
| Plan limits (GPU types, concurrency) | — | not shown by the CLI; the evidence file's figures (Starter: "250 containers + 10 GPU concurrency") were not re-checked. A T4 was granted at once every time. |
| Clients | `pip install modal` in `tmp/modal-venv`; `npm install modal@0.12.0` in `tmp/modal-js` (own package.json) | CLI/Python 1.7.0; JS SDK 0.12.0 (the version the evidence file read) |

The token reaches Modal processes only through `tools/modal-probe/with-modal-env.sh`, which clears the environment
and exports `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `PATH`, `HOME`, `LANG`, `TERM` only (checked: `with-modal-env.sh
env` lists exactly those names). No other key in `.env` reached Modal; no Modal Secret was created; the sandboxes
got only the variables the probe sets (`HOME`, `ENGINE_*`, `DRAFT_MATCH_*`, `MIN/MAX_VIDEO_SECONDS`).

**Prices used** (Modal's own figures, read 2026-12-04): `modal billing rates`: "Nvidia T4: $0.54 / hour",
"CPU (Sandbox): $0.1419 / core / hour", "Memory (Sandbox): $0.024 / GiB / hour", "CPU: $0.0473 / core / hour",
"Memory: $0.008 / GiB / hour". modal.com/pricing, "Per second": "Nvidia T4 $0.000150 / sec"; "CPU
(non-preemptible) ... $0.00003942 / core / sec"; "Memory (non-preemptible) $0.00000667 / GiB / sec"; "Sandboxes are
billed at non-preemptible rates of 3x list price"; the sandbox GPU line reads "GPU See standard pricing". Image
builds: no price on the page (the billing report below shows what one cost). Every sandbox was created with
`cpu = cpuLimit` and `memoryMiB = memoryLimitMiB`, so billing's "max(request, actual)" (evidence file §5) cannot
exceed the request, and a hard lifetime (`timeoutMs`), so each run's worst case was known before it started.

## 2. The image: built on Modal from `worker/Dockerfile.gpu`

**Why `Dockerfile.gpu` and not `Dockerfile` plus a setting.** The two files differ only in `ENGINE_BROWSER` and the
marker line; the GPU file names the mode the worker must refuse software in, so a sandbox started without the
per-exec setting still draws on the card or fails, never silently in software. The CPU comparison in §5 used the
same image with `ENGINE_BROWSER=swiftshader` set on the exec (the files that decide the pixels are identical; the
identity hash in §2 does not include the marker).

**Route.** `modal image build` (Python CLI): "Build an Image from a Dockerfile and publish it as NAME. CONTEXT_DIR is
the build context used to resolve relative COPY paths." (llms-full.txt, CLI reference, read 2026-12-04). The JS SDK
then uses it with `images.fromName("viralfarm-worker-gpu")`. No registry, no registry Secret.

**What was sent to Modal.** Modal's client uploads only the files the Dockerfile's `COPY` lines name, minus the
dockerignore it picks: `<Dockerfile>.dockerignore` beside the Dockerfile first (read in the installed client,
`modal/_utils/docker_utils.py` `find_dockerignore_file`, and `modal/_image.py` `_create_context_mount`).
`tools/modal-probe/list-context.py worker/Dockerfile.gpu .` runs that same code locally: dockerignore
`worker/Dockerfile.gpu.dockerignore`; 44 files, 0.43 MB: `package.json`, `package-lock.json`, `engine/` (README,
GUIDE, THIRD-PARTY, index.html, `src/` 11 files, `tools/` 3, `films/sample` and `films/contract`), `worker/` (the
pipeline's `.mjs` files, README, both Dockerfiles and ignore files, `apt-packages.txt`, `bench/` 2). These are
exactly the 44 git-tracked files under those paths. Nothing personal, no `.env`, `.git`, `tmp/`, `node_modules`.

**Platform.** The base image's digest is a multi-architecture index (`docker manifest inspect`: OCI image index
with `linux/amd64` and `linux/arm64`), so the pin resolves on Modal's default `linux/amd64`; the apt pins (chosen
on x86-64 too) held: the build's "would install" check passed.

**The build** (`tmp/modal-probe/build.log`): 98 s wall, exit 0. Layer 1 `FROM` (the 2.5 GB Playwright base, pulled
and converted) 50.2 s; layer 2, every other step, 33.7 s. Modal's Dockerfile implementation ran every instruction
unchanged (`ARG`, `COPY`, the multi-line `RUN`s, `WORKDIR`, `ENV`): no change to the Dockerfile was needed. Image
`im-BU7XnK0BbqexYZlhM3kX6e`, published as `viralfarm-worker-gpu:latest`. The build printed
`identity: viralfarm-worker x64 3508946b307fb734`: **the same identity as the local `viralfarm-worker:gpu-test`**
built from the same files (`docs/handover/render-gpu-container.md`), so the build is reproducible across the two
builders. Cost (Modal's `billing report --show-resources`): CPU $0.00156, memory $0.00012, egress $0.00002.

**"Modal containers always run as root".** Modal's guide (llms-full.txt, "Using existing images", read
2026-12-04): "Modal containers always run as root (uid 0). The `USER` instruction is ignored, whether it appears in
your Dockerfile or is inherited from a base image". Our Dockerfile has no `USER`; lib/host makes the job's user
(1001) at start. Measured in the sandbox: commands run as `uid=0(root)` with `CapEff 00000000a80c15fb` and
`NoNewPrivs: 1` already set by Modal; the image's `pwuser` is uid 1001. Wrapping the command in `setpriv
--reuid=1001 --regid=1001 --clear-groups --no-new-privs` works under gVisor: `uid=1001(pwuser)`, `CapPrm/CapEff/CapAmb
0`, and the job's user can still open the card (§3). The worker, the browser and the whole render ran as 1001 (§4).
So the privilege drop the adapter needs is a per-exec wrapper, and it holds.

## 3. The question: hardware WebGL in a GPU Sandbox with the network blocked

One JS SDK `sandboxes.create(app, image, { gpu: "T4", cpu: 4, cpuLimit: 4, memoryMiB: 8192, memoryLimitMiB: 8192,
timeoutMs: 480000, blockNetwork: true })`. **GPU and `blockNetwork` together: accepted** (the GPU request goes to
the SDK's older V1 backend, evidence file §4; nothing refused it). Output: `inspect-root.txt`, `inspect-user.txt`,
`renderers-uid0.jsonl`, `renderers-uid1001.jsonl`, `worker-one-frame.txt` in `tmp/modal-probe/*-gpu-check/`.

| What | Command (in the sandbox) | Found |
|---|---|---|
| Runtime | `uname -a`; `dmesg` | `Linux modal 4.19.0-gvisor`; dmesg "Starting gVisor..." |
| Card | `nvidia-smi` | `Tesla T4`, 15360 MiB, driver `620.70.06`, "CUDA UMD Version: 13.5", compute 7.5 (Modal's CUDA guide says "version 610.57.04": the host had a newer driver than the guide states) |
| Device nodes | `ls -la /dev` | `/dev/nvidia5` (not `nvidia0`), `/dev/nvidiactl`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`, all `crw-rw-rw-`; **no `/dev/dri`**, no `/dev/nvidia-caps` |
| Driver settings | `env` | `NVIDIA_DRIVER_CAPABILITIES=all`, `NVIDIA_VISIBLE_DEVICES=GPU-<uuid>` |
| Graphics libraries | `ldconfig -p`; `find` | Modal puts in the driver's user-space set at 620.70.06: `libEGL_nvidia`, `libGLESv2_nvidia`, `libGLX_nvidia`, `libnvidia-glcore`, `-eglcore`, `-glsi`, `-glvkspirv`, `-gpucomp`, `-tls`, `-rtcore`, `libcuda`, NVENC/OpenCL/NGX/opticalflow; and the vendor files `/usr/share/glvnd/egl_vendor.d/10_nvidia.json`, `/etc/vulkan/icd.d/nvidia_icd.json`, `/usr/share/egl/egl_external_platform.d/15_nvidia_gbm.json` (read-only 9p binds). The image's own GLVND `libEGL.so.1` and Vulkan loader do the rest. |
| Capabilities | `/proc/self/status` | root: `CapEff a80c15fb`, `NoNewPrivs 1`, `Seccomp 0`; after `setpriv` to 1001: all 0 |
| Network | `/proc/net/dev`; `getent hosts example.com`; `fetch('https://example.com')` | only `lo`; DNS no answer; fetch `EAI_AGAIN` |
| Disk, memory | `df -h`, `free -m`, `nproc` | `/` 512G; `/dev/shm` 377G (gVisor's, not limited to the request); 8192 MiB (= the limit); 4 CPUs; CPU model "unknown" (gVisor hides it) |
| Host sockets | `grep nvidia /proc/self/mountinfo` | only the three vendor JSON files are NVIDIA mounts; no `nvidia-persistenced` socket bind (the local toolkit's, which lib/host masks). `/run` itself was not listed |

`UNMASKED_RENDERER_WEBGL` from Playwright 1.63's bundled Chromium 153.0.8010.12, headless, one launch per variant
(`renderers-uid*.jsonl`; root and uid 1001 gave the same strings):

| Flags | Renderer |
|---|---|
| `--no-sandbox` only | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`: software |
| `--enable-gpu --ignore-gpu-blocklist` | SwiftShader: software |
| `--use-gl=egl` (no ANGLE backend named) | SwiftShader: software |
| **`--enable-gpu --ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl` (`ENGINE_BROWSER=gpu`)** | **`ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)`** |
| `--use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface --enable-unsafe-webgpu` (Chrome team's) | `ANGLE (NVIDIA, Vulkan 1.4.357 (NVIDIA Tesla T4 (0x00001EB8)), NVIDIA)` |
| gl-egl flags **without** `--no-sandbox`, as uid 1001 (Chromium's own sandbox on) | `ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)` |

Every variant gave WebGL 2. The same table as on the local RTX 2060 (`render-gpu-container-2026-12-04.md` §1): the
same flags reach the card, the same ones fall back silently. **The worker's own check:** `node worker/render.mjs
--film /engine/films/sample/film.js --first 99 --count 1 --scale 0.5` with `ENGINE_BROWSER=gpu`, as uid 1001: exit 0,
record `"renderer":"ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)","mode":"gpu"` (16-17 s with the
browser's start and the time check). The run-time identity on Modal is `viralfarm-worker x64 857e0c08ce278127`, not
the build's `3508946b...`: it hashes the driver's graphics libraries when present (`worker/identity.mjs`), and these
are Modal's 620.70.06, not the local 595.84. Segments drawn on Modal and locally will not be joined (by design).

**Chromium's own sandbox works under gVisor as a non-root user.** That is more than the local hardened container
gives (it runs with `--no-sandbox`); not adopted here, only observed.

**Start times** (JS SDK, measured on this machine in Europe; Modal placed the sandboxes in `MODAL_REGION=eu-west`,
AWS): `create()` returned (scheduled) / the first `exec(["bash","-c","true"])` finished:

| Sandbox | GPU, cores, memory | create() | first exec done |
|---|---|---|---|
| 1st after the build | T4, 4, 8 GiB | 0.9 s | 2.8 s |
| 2nd | T4, 4, 8 GiB | 0.5 s | 1.6 s |
| 3rd (draft) | T4, 8, 16 GiB | 0.8 s | 1.9 s |
| (more in §4) | | | |

The 2.5 GB image did not slow the first start after the build (how Modal achieves that was not looked into; the
worker's one-frame render took 17.2 s in the first sandbox and 16.5 s in the second). Not measured: a start in another region, under load, or after the image has gone unused for days.

**Exec timeouts do not kill the command's children** (evidence file §11, "not found"). `exec(["bash","-c","sleep
301 & setsid sleep 302 & sleep 303"], { timeoutMs: 3000 })`: the SDK threw `Deadline exceeded while streaming stdio
for exec ...` after 3 s; 2 s later all three `sleep`s (background, new session, and the foreground one) were still
running, reparented to pid 1 (`exec-timeout.txt`). Only `terminate()` (or the sandbox's lifetime) ends them.

## 4. The sample film, rendered in the Sandbox

`probe.mjs render`: one sandbox per render, from `viralfarm-worker-gpu`, `blockNetwork: true`, `cpu = cpuLimit = 8`,
`memoryMiB = memoryLimitMiB = 16384`. Inside, as uid 1001 through `setpriv`: a 6.6 s 220 Hz tone made by ffmpeg as
the stand-in voice (the tests' `toneWav`), then lib/render's driver, reproduced (`lib/render/driver.ts`): the
worker's `syncReport` (beats against words, the picture at every declared cut), then `renderFilm` with lib/pipeline's
placeholders (draft: scale 0.5, 15 fps, chunks of 30; final: scale 1, 30 fps, chunks of 60; `RENDER_CONCURRENCY`
4; time check `sampled`, 6 samples; length bounds 1 to 180 s; the draft comparison measured but not refusing, as
lib/render sets it). The film and its words are the image's own `engine/films/sample`. The result was copied out by
`exec(["bash","-c","cat <file>"], { mode: "binary" })` and checked here with `ffprobe` and `ffmpeg -xerror`.

**Not the same clock as the local figures.** The local times (`render-gpu-container-2026-12-04.md` §4) are lib/render's
block clock: container start to removal, copy-in, the driver, lib/pipeline's page probe and the copy-out. Here:
sandbox `create()` to `terminate()` returning, with the driver and the copy-out but **without** lib/pipeline's probe
(a TypeScript stage on the control plane, not reproduced). So the Modal figures leave out work the local ones include.

| Render | Where | Driver: sync + renderFilm | Sandbox, create to terminate | Card peak / busy | Local, same 8 cores / 4 browsers |
|---|---|---|---|---|---|
| Draft (105 frames, 540 x 960, 15 fps) | T4 | 97.9 s: 39.2 + 58.4 | 102.7 s | 2,316 MiB / 8.6 % | 81.7 s (RTX 2060; 2 cores: 105.0 s) |
| Final (210 frames, 1080 x 1920, 30 fps) | T4 | 304.7 s: 177.1 + 127.4 | 309.5 s | 3,023 MiB / 6.9 % | 226.9 s (2 cores: 292.5 s) |
| Draft, software (SwiftShader) | no GPU, 8 cores | 170.0 s: 58.3 + 111.2 | 173.9 s | — | 205.4 s (`render-tool-2026-12-04.md`, sandbox mode, 8 / 4) |

The software draft: same image with `ENGINE_BROWSER=swiftshader` on the exec, no `gpu` (so the SDK's V2 backend:
its sandbox ID had the other form, `sb-01M91...`); renderer `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device
(Subzero) ...)`, mode `swiftshader`, identity `viralfarm-worker x64 3508946b307fb734` (no NVIDIA libraries to hash:
the build's identity); h264 540 x 960, 15/1, 105 frames, 7.000 s, decodes cleanly. Start: `create()` 0.1 s, first
exec 0.9 s.

Both GPU files: the renderer on record `ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)`, mode `gpu`,
image `viralfarm-worker x64 857e0c08ce278127`; draft h264 540 x 960, 15/1, 105 frames, 7.000 s, AAC 7.000 s, 3.87 MB;
final h264 1080 x 1920, 30/1, 210 frames, 7.000 s, AAC 7.000 s, 15.5 MB; both decode with no error; a frame from 3 s
into the draft shows the sample's figure, buildings and lettering drawn properly. Copy-out: 0.4 s and 1.1 s.

**What the times say.** On the T4 the render took 26 % (draft, 102.7 against 81.7 s) and 36 % (final, 309.5 against
226.9 s) longer than in the local RTX 2060 container at the same core count, although the Modal clock leaves out
the page probe; the card was again barely used (7 to 9 % busy, 2 to 3 GB of its 15 GB), so the card is not the
limit. The largest part of the final's driver time is `syncReport` (one page, serial: posing and drawing the frames
around every declared cut), 177 s of 305 s. A Modal "core" is a physical core (2 vCPUs, evidence file §5) of an unstated model (`model name: unknown`
under gVisor). The sync check's share was not separated locally, so how much of the gap is that stage is not known.
Per second of film, draft plus final: (97.9 + 304.7) / 7 = 57.5 s of driver time, against 44.1 locally at 8/4.

**Software on Modal's cores was faster than locally**: the draft in SwiftShader took 170.0 s against 205.4 s in the
local software sandbox at the same 8 cores (the local machine: 16 cores, unloaded except by the Verifier's tests).
Still 1.7 times the T4's 97.9 s for the draft; the final in software was not run (locally 917.3 s at 8 / 4).

**Cost per render at these settings.** The ledger (§5) prices every sandbox at the Sandbox (3x) CPU and memory
rates, the most it could cost. Modal's own billing report charged less, and its figures fit only one reading
(inference from the figures; no Modal page read here says it): **in a GPU sandbox, CPU and memory are billed at the
list (preemptible) rates**, $0.0000131 per core-second and $0.00000222 per GiB-second; the 3x rate applied to the
CPU-only sandbox alone. Check: list rates for the four GPU sandboxes' 3,564 core-seconds and 7,128 GiB-seconds plus
Sandbox rates for the software draft's 1,392 and 2,784 give CPU $0.1016 and memory $0.0344; Modal's report: CPU
$0.0995, memory $0.0337 (our durations include a little client overhead). The evidence file says GPU sandboxes are
preemptible, and the pricing FAQ ties the 3x to non-preemptible resources, which fits. So a T4 sandbox with 8 cores
and 16 GiB costs about $0.000150 + $0.000105 + $0.000036 = $0.00029 a second: **draft about $0.03, final about $0.09**
for the 7-second sample, and the software draft (8 cores, Sandbox rates) about $0.073, more than the GPU draft.
With the card 7 to 9 % busy, fewer cores per sandbox (the local runs suggested about 2 cores per browser) is the
next lever on cost; not measured here.

## 5. Money

Limit USD 3.00, paid work to stop at 2.50. Ledger (each sandbox: create-to-terminate as seen by the script, rounded
up to the second, x its per-second rate at the request; each line rounded up to the cent):

| # | What | UTC | Resources | Cost |
|---|---|---|---|---|
| 1 | image build | 23:22:27-23:24:06 | Modal's builder | Modal's report: CPU 0.00156 + memory 0.00012 + egress 0.00002 -> 0.01 |
| 2 | sandbox, gpu-check (failed on a script bug) | 23:25:10-23:25:34 | T4, 4 cores, 8 GiB | 25 s x 0.000361 -> 0.01 |
| 3 | sandbox, gpu-check | 23:25:58-23:26:35 | T4, 4 cores, 8 GiB | 38 s x 0.000361 -> 0.02 |
| 4 | sandbox, draft on T4 | 23:27:25-23:29:08 | T4, 8 cores, 16 GiB | 104 s x 0.000572 -> 0.06 |
| 5 | sandbox, final on T4 | 23:29:25-23:34:35 | T4, 8 cores, 16 GiB | 310 s x 0.000572 -> 0.18 |
| 6 | sandbox, software draft | 23:34:55-23:37:49 | 8 cores, 16 GiB | 174 s x 0.000422 -> 0.08 |
| | **Total** | | | **0.36** (unrounded 0.335) |

Modal's own figures, read at 23:39 UTC: `modal billing report --for today --show-resources`: image build $0.0017
(CPU 0.00156, memory 0.00012, egress 0.00002); the probe's app: T4 $0.0681 (= 454 GPU-seconds x $0.000150, exactly
the four GPU sandboxes' durations), CPU $0.0995, memory $0.0337; **total $0.203**. `modal billing summary --json`:
`metered_cost` 0.30002424, `credits` -0.30, `billed_cost` 0: covered by the plan's monthly credits, nothing charged
to the card. The ledger (0.36) is above both, as intended: it priced CPU and memory at the 3x rate throughout (see
§4 for why Modal charged less). The report may still grow a little as late usage is posted.

## 6. What this means for the Modal adapter (`lib/host`'s interface)

Inference from the measurements above and `docs/evidence/modal-sandboxes.md`; nothing here is built.

| lib/host | Modal setting | Measured here |
|---|---|---|
| `image` | `images.fromName("viralfarm-worker-gpu")` (built by `modal image build -f worker/Dockerfile.gpu`, re-run on every change in `engine/`, `worker/` or the lock file) | builds unchanged in 98 s; no registry needed |
| `limits.cpus` | `cpu` and `cpuLimit` (physical cores; same value, so billing is bounded) | accepted with a GPU; `nproc` = the limit |
| `limits.memoryMb` | `memoryMiB` and `memoryLimitMiB` | `free` shows exactly the limit |
| `limits.maxSeconds` | `timeoutMs` (whole sandbox) + `idleTimeoutMs`; per command `exec` `timeoutMs` | the exec timeout does NOT kill children (§3): the adapter must kill the process group itself (run each command under its own `setsid` and kill the group on timeout) or `terminate()` the sandbox |
| `limits.pids`, `workDiskMb`, `workFiles`, `tmpDiskMb`, `shmMb` | **none**: no process limit, disk fixed at 512G, `/dev/shm` 377G | must be enforced inside the box (e.g. `prlimit --nproc` on the dropped user, size-limited mounts made as root before the drop: untested) or accepted as a gap |
| no network; `allowList` | `blockNetwork: true`; an allow-list is an `outboundPolicy` (evidence §2) | GPU + `blockNetwork` together accepted; only `lo`; DNS and HTTPS fail |
| `env` | per-exec `env` (or the sandbox's `env`) | only what is passed, plus Modal's own `MODAL_*` ids and `NVIDIA_*` |
| the job's user (not root) | none: every `exec` is root (`NoNewPrivs` already 1, `CapEff a80c15fb`); wrap every argv in `setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs` | works under gVisor: caps 0, the card's nodes still usable (0666), the whole render ran so; Chromium's own sandbox also works as 1001 |
| `gpu` | `gpu: "T4"` (or a list in order of preference) | the card, the driver's EGL/GLES/Vulkan libraries and vendor files are put in by Modal; nothing in the image |
| `ENGINE_GPU_RENDERER` | unchanged: `NVIDIA` matches `Tesla T4` | the worker's own check passed |
| copy in | `exec(["bash","-c", ...])` with the data on stdin or base64 in argv (used here for small files); the evidence file suggests a tar on stdin | small files only were tried |
| copy out | `exec([... "cat" or "tar -c" ...], { mode: "binary" })` read through our own checked reader | 3.9 and 15.5 MB in 0.4 and 1.1 s |
| destroy | `terminate()`; the sandbox's `timeoutMs` as the backstop | every sandbox here was terminated by the script; none left running |

What Modal cannot give, and the adapter must handle or accept:
- **Root.** Commands always start as root; the drop is ours, per exec (measured to work).
- **No process, disk, `/tmp` or `/dev/shm` limits.**
- **An exec's timeout leaves its processes running** (measured): kill by process group, or terminate the sandbox.
- **Preemption of GPU sandboxes** (evidence §4: "GPU Sandboxes are subject to preemption"): not seen in five runs; a
  render must be restartable (lib/render already restarts from the beginning).
- **The driver can change under us.** Modal's guide names driver 610.57.04; this host had 620.70.06. The run-time
  identity hashes the driver's libraries, so a draft and its final drawn on hosts with different drivers get
  different identities, and segments from different hosts would not be joined. A render that is split across
  sandboxes must check that they share a driver (the identity does this already, by refusing).
- **The app object.** `apps.fromName(name, { createIfMissing: true })` creates an app that lists as `deployed`
  with 0 tasks; it held nothing and cost nothing, but it has to be stopped (`modal app stop -y <id>`) to leave
  nothing behind, or kept as the adapter's one app.

## 7. Not checked

- Plan limits (GPU concurrency, container count) and whether more than one T4 at once is granted.
- More than one browser per GPU sandbox for a long film, two GPU sandboxes at once, the Vulkan backend under load.
- Other GPU types (L4, A10); fewer cores per T4 sandbox (2 or 4), which is where the cost is.
- lib/pipeline's page probe in the sandbox (left out of the times above), and the full lib/render path (no adapter).
- The software final; software at 4 and 16 cores; one heavy frame per core count (DEPLOYMENT.md step 3).
- A start after the image has been unused for days, in another region, or with the account under load.
- `prlimit`/size-limited mounts inside gVisor; how disk writes fail at the quota; whether `/run` holds any host
  socket; the VM runtime (GPU sandboxes are gVisor only, evidence §4).
- Whether the exec output Modal keeps (10 minutes) or the sandbox logs it keeps (1 day on Starter) hold anything a
  job printed (nothing secret was printed here).

## Scripts

- `tools/modal-probe/with-modal-env.sh <command>`: runs a command with only Modal's two token variables (read from
  `.env`, never printed) and PATH/HOME/LANG/TERM.
- `tools/modal-probe/list-context.py <Dockerfile> <context>`: the exact file list Modal's client would upload for a
  Dockerfile build, using the client's own code; fails if anything secret or personal is in it.
- `tools/modal-probe/probe.mjs --spend-limit <USD> gpu-check|render|status|cleanup`: one sandbox per run; refuses to
  start unless its worst-case cost (lifetime x rate) is under the limit; terminates the sandbox on success, error,
  SIGINT, SIGTERM and SIGHUP; `cleanup` terminates any running sandbox of its app. Needs the npm package `modal`
  (default `tmp/modal-js/node_modules/modal`, `--sdk` to change).
