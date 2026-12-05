# Verification: RENDER_MODE=sandbox-gpu (commits e5772fe, e953f55), 2026-12-04/05

**COMPLETE.** Verifier role (docs/ORCHESTRATION.md role 3). Machine: x86 Linux, NVIDIA RTX 2060 (6 GB) that also drives
the desktop (Xorg, gnome-shell), driver 595.84, NVIDIA Container Toolkit 1.19.1, Docker with NVIDIA's runtime, 31 GB RAM.
Image under test: `viralfarm-worker:gpu-test`, already built from worker/Dockerfile.gpu, NOT rebuilt; its worker and
engine files were checked identical to the tree. The Implementer's account was not used as evidence; every claim below
was re-measured. No product code, RTM or REQUIREMENTS changed. Every container started was removed (listed at the end).

## The answers

**1. Is it safe to render ONE real video on this machine in `sandbox-gpu` mode, the film being hostile? Yes, with these
precautions.** The container holds with the card: no network of any kind, no socket of the host's (the
nvidia-persistenced mask works), no capability, a read-only root, noexec everywhere it can write (one exception that is
full), the CPU, process and lifetime limits as before, the default mode untouched. What it does not hold is memory: a
film can take the host's RAM through the card without limit (F1). Precautions for the one run:
- Watch the host's memory during the render and kill the job container if it climbs: e.g. a loop that runs
  `docker rm -f` on the `vf-job-` container when MemAvailable falls under 8 GB. (F1: a film took 6 to 10 GB past a 1 GB
  limit in testing; the 31 GB host is the only bound; the desktop, Postgres and other agents share it.)
- Save open work on the desktop first: it shares the card; it survived every test here, but a driver fault would take it.
- Use an image built from this commit or later as RENDER_GPU_IMAGE (`viralfarm-worker:gpu-test` is): a stale image hangs
  and is charged to RENDER_TIMEOUT_MS (F3). Set RENDER_TIMEOUT_MS to a few minutes for the one run.
- Render the draft and the final both in `sandbox-gpu` (F5: a software draft shows different lit windows).
- Do not trust the record's renderer string as proof the card drew (F2); for one run on this machine the card is there.
- Accept knowingly: Chrome runs `--no-sandbox`, so an exploit of the renderer gets native code in the container, and in
  this mode that code can talk to the NVIDIA kernel driver (/dev/nvidiactl, /dev/nvidia0 are 0666; CUDA works). A bug
  in that driver is a host compromise. For one render, with the driver current, that is a small and accepted risk.

**2. Would I allow this mode for customers' jobs on a shared host? No, not now.** Conditions before I would:
- F1 fixed or bounded: card memory and the host memory it spills into must be bounded per job (e.g. one job per card
  at a time with a watchdog on the GPU process's memory and the host's, or a VM per job), and the card must not drive
  a desktop or anything else.
- One customer per card at a time, or per-job VMs with the card passed through: the card's kernel driver, its memory
  and its time are shared and unpartitioned (a consumer card has no MIG); a job can see the whole card's load.
- F2 fixed (the renderer taken from the browser process, not the page), F3 fixed (the driver exits after its result;
  openPage closes its server when the launch options throw), F4 settled (no charge for a container that never started).
- F5 settled (renderer-independent shader hash, or draft and final pinned to one renderer identity).
- The NVIDIA driver kept current, and the risk of its kernel interface stated in the product's security notes.

## Faults, most serious first (each test fails now)

| # | Severity | What | Test |
|---|---|---|---|
| F1 | HIGH | WebGL textures past the card's memory take host RAM outside the container's memory limit (1 GB limit: cgroup 262 MiB, host lost 6170 MiB) | `tests/render-verify5-gpu-memory.spec.ts` |
| F3 | MEDIUM | A RENDER_GPU_IMAGE older than the commit: the worker fails at once but never exits; the render runs to RENDER_TIMEOUT_MS, charged every block (100 s timeout: 4 blocks) | `tests/render-verify5-gpu-states.spec.ts` ("older than the commit") |
| F4 | MEDIUM | A render whose container never started (no such card; also sandbox mode, no image) costs the customer one block | `tests/render-verify5-gpu-states.spec.ts` ("never started") |
| F5 | MEDIUM | GPU and software draw different lit windows (mean 18.6, local 217 against limits 3 / 30, all 105 frames); nothing ties a draft and its final to one renderer | measured, no test (two full renders); method below |
| F2 | LOW | The film can set `window.engineRenderer`: a software render (no card) is accepted and recorded as NVIDIA, by the worker and the control plane | `tests/render-verify5-gpu-spoof.spec.ts` |

## Risks accepted by design (stated plainly)
- The NVIDIA kernel driver's whole interface is open to code in the job (device nodes 0666; CUDA works although the
  option asks for `graphics` only; the toolkit injects its full driver set). Combined with Chrome's `--no-sandbox`, a
  Chrome bug plus a driver bug is a host escape. Not tested by hand-made ioctls.
- No bound on the card's memory or time per container; one job can slow another. Filling the card did not make another
  render fail or change (byte-identical output); GPU-time starvation was not tried.
- A job can read the whole card's state (UUID, bus address, memory used, utilisation, temperature): other tenants'
  activity is visible. Processes are hidden (NVML lists none).
- The toolkit's `/run/nvidia-ctk-hook<uuid>` tmpfs is writable (1777) and not noexec, but full (4 KiB, 0 free).
- The persistenced mask depends on mount order (it holds with this toolkit); lib/host does not check it after start.
- `startArgs` called directly with `gpu` null/false/0/'' gives the default arguments (DockerHost.start refuses null/false).

## Tests written (one file per vitest run)
- `tests/render-verify5-gpu-args.spec.ts`: 2 passed (default arguments byte for byte against the real parent commit).
- `tests/render-verify5-gpu-memory.spec.ts`: 1 FAULT, fails.
- `tests/render-verify5-gpu-spoof.spec.ts`: 1 RISK passed, 1 FAULT fails.
- `tests/render-verify5-gpu-states.spec.ts`: 3 RISK passed, 2 FAULT fail. (Each test run alone with `-t` is fine.)
`npx tsc --noEmit` reports nothing in these files. `node tools/check-rtm.js`: all 165 live requirements have a row.

## Not checked
- A Docker daemon without NVIDIA's runtime (needs a host setting changed); read only.
- Hand-made ioctls to the NVIDIA kernel driver, /dev/nvidia-uvm-tools, MPS; GPU-time starvation of another job or the
  desktop (long shaders could freeze this machine's display).
- Host memory exhaustion pushed to the out-of-memory killer (deliberately not done on a shared machine).
- A full render through lib/render in sandbox-gpu (the Implementer's test does one; my lib/render runs were the failure
  states). The studio change (e953f55) was read: it only adds `sandbox-gpu` as a choice, requires RENDER_GPU_IMAGE, and
  hands the mode to lib/render; not run.
- Other cards, drivers or Modal; whether two NVIDIA cards or drivers draw the same lit windows.
- lib/projects, lib/voice, lib/runner, lib/credits (another agent's work), except reading that a render's cost is
  reported as charged.

## Details

### F1 - HIGH - a film's WebGL textures take the host's memory outside the container's memory limit
Test: `tests/render-verify5-gpu-memory.spec.ts` (FAULT, fails now). lib/host's container with `gpu: {}` and a 1 GB memory
limit; a page in the engine's own gpu browser (plain JavaScript, no exploit) allocates 2048 x 2048 textures past the
card's free memory. Run 2026-12-05: asked 8628 MiB, got all 8640 MiB, no GL error, no lost context; the container's
cgroup peaked at 262 MiB; the host's MemAvailable fell by 6170 MiB. By hand, 12 GB of textures in a 1 GB container
took the host's "used" from about 4 GB to 14.4 GB; all of it came back when the browser closed. The NVIDIA driver keeps
what does not fit on the card in host memory that the kernel driver allocates, which the container's memory cgroup does
not count. Nothing bounds it but the host's RAM: a film asking for more than the host has would drive the whole machine
(the desktop, Postgres, the control plane, other jobs) into the kernel's out-of-memory killer. (Not pushed that far.)

### F2 - LOW - the film can name the card: a software render is accepted as a GPU render
Test: `tests/render-verify5-gpu-spoof.spec.ts` (RISK passes, FAULT fails now). Every renderer check in gpu mode (worker/page.mjs
on the run's page and on every fresh page, the segment record, and lib/render's "second check on the control plane", which
reads that same record) reads `window.engineRenderer`, a global the engine's driver sets in the page before the film's
`build()` runs, in the film's own JavaScript realm. In the GPU image started without the card (what Chrome sees when the
card does not reach it: llvmpipe, no error), the honest sample film is refused ("drawing in software ... llvmpipe"), but the
same film with one added line `window.engineRenderer = 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/...)'` renders,
exits 0, and its record says NVIDIA, mode gpu. The control-plane check is therefore not independent of the film.
Severity is low because, with the card present, a film cannot by itself make Chrome draw in software (below), so the
spoof only hides a fallback that something else caused; the stated guarantee is still false. The truth is available
outside the page: the DevTools protocol's `SystemInfo.getInfo` (browser process) reports the GPU and WebGL's feature
status (after the GPU process was disabled it said `webgl: disabled_off`).

What does hold (measured by hand, crash.mjs in the scratchpad, GPU container with the card): Chrome's GPU process crashed
on purpose (DevTools `Browser.crashGpuProcess`) mid-session. Crash 1 and 2: the run's page refuses to draw ("WebGL context
was lost", the engine's own guard), fresh pages come back on the NVIDIA card. Crash 3 onwards: WebGL is disabled in that
browser; new contexts fail, fresh pages are refused ("Error creating WebGL context"). No silent fall back to SwiftShader
(even though Playwright passes `--enable-unsafe-swiftshader`), and no frame drawn after a lost context is accepted. A
hostile film could swallow the `webglcontextlost` event before the engine's listener (a capture listener on window); that
would give it blank frames of its own film, not someone else's: not tested further.

### Default mode unchanged - holds
Test: `tests/render-verify5-gpu-args.spec.ts` (2 passed). lib/host as it was at the parent of e5772fe is read out of git
into tmp/, imported, and run beside today's on 2000 random settings (CPUs, memory, stage, user, env pairs, images):
`hostConfig` equal, `startArgs` without the gpu option (absent or `undefined`) equal element for element and as JSON text.
lib/render's `sandbox` branch is untouched by the diff; `SandboxBox.start` adds `gpu` only when given. RISK noted in the
same file: the exported `startArgs` treats `gpu` = null/false/0/'' as "no card" (DockerHost.start refuses null and false,
so only a direct caller of `startArgs` could meet it).

### The container with the card: what a job can reach (as the job's user, uid 1001, by hand)
Started with lib/host's own `startArgs(..., gpu: {})` (render stage, 4 CPUs, 6 GB, pids 512).
- Capabilities all 0, NoNewPrivs 1, seccomp filter on; `docker exec -u 1001:1001` gives groups `1001` only (the toolkit's
  `video`/`render` groups are not on exec'd processes), so `/dev/dri/card1` and `/dev/dri/renderD128` (0660) cannot be
  opened; `/dev/nvidia0`, `nvidiactl`, `nvidia-modeset`, `nvidia-uvm`, `nvidia-uvm-tools` are 0666 and can.
- Network: TCP to 1.1.1.1, 8.8.8.8, the Docker bridge 172.17.0.1 (2375, 22), 192.168.1.1, 169.254.169.254 and an IPv6
  address: ENETUNREACH; UDP the same; DNS lookup EAI_AGAIN; 127.0.0.1 and ::1 are the container's own loopback
  (ECONNREFUSED on Postgres's port). Only interface `lo`.
- Sockets: `/proc/net/unix` empty; `find / -type s` finds none; the host's X server's abstract socket
  `@/tmp/.X11-unix/X1` (present on the host) and other abstract names: ECONNREFUSED (another network namespace). Docker,
  containerd, D-Bus, X and Wayland socket paths: ENOENT.
- nvidia-persistenced: the host daemon runs and its socket is world-writable on the host. In the container the toolkit's
  bind of it sits UNDER the commit's read-only tmpfs in mount order, so the path gives ENOENT; abstract names tried give
  ECONNREFUSED. The mask is effective with this toolkit (1.19.1, legacy hook under runc). It depends on that order: nothing
  in lib/host checks after start that the socket is really hidden (the Implementer's test does).
- Writable places (every mount point tried): `/app/job`, `/tmp`, `/dev/shm`, `/dev/mqueue` (the container's own IPC
  namespace), and one more the lib/host header does not list: the toolkit's `/run/nvidia-ctk-hook<uuid>` tmpfs, mode 1777,
  mounted WITHOUT noexec/nosuid/nodev, 4 KiB and already full (0 bytes free): only empty files can be made there. RISK.
- noexec holds: a binary copied to /tmp cannot be run, and `ld-linux /tmp/x` fails ("failed to map segment").
- Host files through the toolkit: read-only binds of single driver files (libraries, `nvidia-smi`, `nvidia-persistenced`,
  `nvidia-cuda-mps-*`, `nvidia-debugdump`, firmware, `10-nvidia.conf`, EGL/Vulkan JSON), no directory of the host's.
  `/proc/driver/nvidia/gpus/*/information` and `nvidia-smi -q` show the card's UUID, VBIOS, bus address, temperature,
  power, total memory used and utilisation: a job can watch the whole card's load (other tenants' activity), a side channel.
- Limits with the card (docker inspect): Memory = MemorySwap = 6 GB, NanoCpus 4e9, PidsLimit 512 (a loop of `sleep &`
  as the job user stops at "Cannot fork"), ReadonlyRootfs, ShmSize 1 GB (noexec), CapDrop ALL, no CapAdd, not privileged,
  no Binds/Devices/GroupAdd, one DeviceRequest (capabilities graphics, gpu). The lifetime (`sleep <maxSeconds>` as pid 1's
  child) is in the unchanged arguments. The memory limit does NOT bound memory taken through the card: F1.

### Native code with the card (simulated exploit)
Chrome runs with `--no-sandbox`, so a film that exploits the renderer gets native code as uid 1001. Simulated with a
separate container started from the same arguments plus a read-only folder holding a probe built on the host
(`gpuprobe.c`, scratchpad; this extra folder is NOT part of the product's container):
- CUDA works as the job user (cuInit, a context, cuMemAlloc of all 5.4 GB free): `capabilities=graphics` does not
  restrict compute (the toolkit injects libcuda anyway, as the Implementer measured).
- NVML lists no processes from inside the container (graphics and compute: 0), though Xorg and gnome-shell use the card.
- Another container's memory: container A wrote a 2 GB pattern into card memory and exited; container B (and A again)
  allocated all 5.4 GB free and read it back: 0 non-zero words, 0 pattern hits. Freed card memory is scrubbed.
- Pinned host memory through CUDA (cuMemHostAlloc) IS charged to the container's cgroup: 3 GB asked in a 1 GB container
  was OOM-killed (memory.events oom_kill 1). Contrast F1 (GL textures are not charged).
- Not tried: hand-made ioctls to the NVIDIA kernel driver (its whole interface is open to the job: /dev/nvidiactl and
  /dev/nvidia0 are 0666), /dev/nvidia-uvm-tools event tracking, MPS. The kernel driver is the largest new attack surface
  this mode adds; a fault in it is a host compromise. That is the risk accepted by design.

### The card's memory filled by another job
Native fill (5440 MiB of 5468 free, held 60 s) and WebGL fill (12 GB of textures): the other container's segment render
(5 frames, 0.5) succeeded with byte-identical output (same video sha256, same first and last frame PNG hashes) as with an
idle card; Xorg and gnome-shell kept running. There is no per-container bound on the card's memory or its time.

### F3 - MEDIUM - a stale RENDER_GPU_IMAGE hangs the render, charged until RENDER_TIMEOUT_MS
Test: `tests/render-verify5-gpu-states.spec.ts`, "older than the commit" (FAULT, fails now). On this machine
`viralfarm-worker:test` was built (2026-12-04 18:12) before e5772fe, so its engine does not know `ENGINE_BROWSER=gpu`.
Named as RENDER_GPU_IMAGE, the worker fails at once - the driver prints `VF_RESULT {"ok":false,"code":"page-error",
"message":"... ENGINE_BROWSER must be \"chrome\" or \"swiftshader\", not \"gpu\""}` within seconds (reproduced by hand)
- but the node process never exits: engine/tools/page.mjs `openPage` starts its page server (`serve()`) and then calls
`launchOptions(mode)` outside its try, so the server is left listening and keeps the driver alive; the driver script does
not exit after printing its result. `box.run` waits for RENDER_TIMEOUT_MS (default 30 minutes) while lib/render charges
a block every RENDER_BLOCK_SECONDS. Measured: blocks of 30 s, timeout 100 s: 101 s, 4 blocks, 480 credits, message "the
render took longer than RENDER_TIMEOUT_MS". With the defaults that is up to 60 blocks for a render that failed in its
first second, through ViralFarm's misconfiguration. (The current software image rebuilt from today's tree would know
`gpu` and draw on the card; this is about any image older than the commit.) First seen as a 900 s test timeout.

### F4 - MEDIUM - a render whose container never started costs the customer a block (every mode)
Test: same file, "never started" (FAULT, fails now). lib/render charges block 1 before `start()` (lib/render/blocks.ts,
README guarantee 2). `RENDER_GPU_DEVICES=7` (no such card): `gpu-unavailable`, message "the graphics card asked for
(device=7,capabilities=graphics) is not available on this machine", no container left, renderer null - and 1 block
(120 credits at the test's price) charged. sandbox mode with a missing worker image: the same, 1 block. So the GPU mode
is consistent with the other mode, and both charge the customer for ViralFarm's machine state. The GPU mode adds new
machine states that do this (no NVIDIA runtime, no card, card index wrong, card in use by a driver that refuses).

### Machine states that do fail cleanly (RISK tests, pass)
- No such card (`RENDER_GPU_DEVICES=7`): refused `error`, named reason above, nothing drawn, no container left.
- A RENDER_GPU_IMAGE tag that does not exist: `[start-failed] the image ... is not available locally (it is never pulled
  at start)`, no container left (1 block charged: F4).
- The GPU image in plain `sandbox` mode (no card): refused, "the browser is drawing in software (ANGLE (Mesa, llvmpipe
  ...)) ... gpu mode never falls back to software" (1 block charged).
- Not reproduced: a Docker daemon without the NVIDIA runtime (would need a host setting changed); read only:
  `checkGpuRuntime` refuses with `gpu-unavailable` before `docker run`.
- "Busy card": the card's memory full from another container (above): renders succeed, identical output. A card busy
  with long shaders from another tenant was not tried (risk of freezing this machine's desktop, which uses the card).

### Determinism and the draft-against-final check (whole 7-second sample, in containers made by lib/host's arguments)
Rendered with `worker/render.mjs --keep-frames` (each frame's PNG kept), compared with the worker's own metric
(`draftDifference`: 54 x 96 colour blocks, whole-frame mean and largest 3 x 3 local mean; limits at scale 0.5 are
DRAFT_MATCH_MAX 3 and DRAFT_MATCH_LOCAL_MAX 30, not changed). Script: `cmp.mjs` in the scratchpad.
- GPU draft twice (0.5, 15 fps, 105 frames): all 105 PNGs identical (md5), the two videos identical (sha256).
- GPU final twice (full size, 30 fps, 210 frames): all 210 PNGs identical, the two videos identical.
- GPU draft against GPU final, every draft frame n against final frame 2n: worst mean 1.83 (frame 27), worst local
  16.25 (frame 44); 0 of 105 frames over the limits. The worker's own sampled check agreed (0.99 / 8.21).
- The picture with the card's memory full from another container: identical (above).

### F5 - MEDIUM - the picture depends on the renderer far beyond the draft limits; nothing ties a draft and its final to one
Software draft (the software image, SwiftShader, same engine and film files: checked file by file) against the GPU
draft: worst mean 18.56 (frame 53), worst local 216.84 (frame 78); ALL 105 frames over the limits; against the GPU
final, the same (18.81 / 216.92). Looked at: different windows are lit. engine/src/city.js picks lit windows with
`fract(sin(dot(p, ...)) * 43758.5453)` in the shader, whose result depends on the GPU's `sin` precision. So a draft the
customer approved in `sandbox` mode and a final in `sandbox-gpu` (or two cards or driver versions; not measured) show
different buildings. lib/render compares a final with the workspace's draft by film hash and file hash only, not by
renderer or mode, and only reports. Chunks with different image identities are not joined (the identity hashes the
NVIDIA libraries), so one video is never a mix. Not a test file (it needs two full renders, ~5 minutes): the numbers
above, the method in this section. The fix is outside this commit: a hash in the shader that does not depend on float
`sin` precision (an integer hash in GLSL ES 3.0), and/or a draft and its final pinned to one renderer identity.
