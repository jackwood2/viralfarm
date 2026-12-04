# Handover: the job container on the graphics card (`RENDER_MODE=sandbox-gpu`)

Status: IN PROGRESS (Implementer, 2026-12-04). Updated after each finished step.

## The task (stands alone)

Make the sandboxed job container render on the machine's NVIDIA card, keeping every protection the sandbox has
today (no network, read-only root, the same mounts and limits, a non-root user, `checkImage`'s credential guard and the
worker's image identity in every record), as a third, opt-in mode `RENDER_MODE=sandbox-gpu`. The default `sandbox`
mode and its image (`viralfarm-worker:test`, which a Verifier is using) must not change: never rebuild or retag that
tag; the GPU image is `viralfarm-worker:gpu-test` from `worker/Dockerfile.gpu`. Steps: (1) prove by hand that headless
Chrome in a GPU container reports a hardware WebGL renderer, and make the render fail loudly if it is not hardware;
(2) build it in: the image variant, an off-by-default GPU option in `lib/host`, the `sandbox-gpu` mode in `lib/render`;
a machine without a card fails at start; (3) draft-against-final picture check on every frame of the sample, at 0.5 and
0.25, inside the existing limits (never loosen); two and three GPU containers at once; (4) measure, write
`docs/research/render-gpu-container-2026-12-04.md` (draft/final wall time, cores 2/4/8, GPU memory, 15 s and 60 s
projections, the 60-second-film-under-an-hour answer, the bottleneck, notes for Modal); (5) tests in
`tests/render-gpu-container.spec.ts` (skipped without an NVIDIA runtime or card). Allowed files: `worker/`,
`lib/host/` (additive), `lib/render/`, `engine/tools/page.mjs` (additive), that test, `docs/research/`, this file.
No commits, no npm install, no sudo, no `.env`, no Modal account.

## Proven so far

Host: Docker 29, runtimes `io.containerd.runc.v2 nvidia runc` (default runc), NVIDIA Container Toolkit 1.19.1,
driver 595.84, RTX 2060 6 GB.

**The existing image already has what is needed.** `viralfarm-worker:test` (unchanged) contains `libegl1` and
`libglvnd0` 1.7.0, `libvulkan1` 1.3.275, Mesa 25.2.8. With `--gpus all -e NVIDIA_DRIVER_CAPABILITIES=graphics,utility`
the toolkit injects the driver's user-space libraries (`libEGL_nvidia.so.0`, `libGLESv2_nvidia.so.2`,
`libGLX_nvidia.so.0`, `libnvidia-glcore`, `libnvidia-eglcore`, ... at 595.84), `/usr/share/glvnd/egl_vendor.d/10_nvidia.json`,
`/etc/vulkan/icd.d/nvidia_icd.json` and the EGL external-platform files. Device nodes added: `/dev/nvidia0`,
`/dev/nvidiactl`, `/dev/nvidia-modeset`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`, `/dev/nvidia-caps/`.
No library had to be added to the image.

By hand, hardened as lib/host does (`--network none --user 1001:1001 --read-only --cap-drop ALL
--security-opt no-new-privileges:true --tmpfs /tmp ... --shm-size 1g -e HOME=/tmp`) plus `--gpus all
-e NVIDIA_DRIVER_CAPABILITIES=graphics,utility`, Playwright 1.63's bundled Chromium, `headless: true`, `--no-sandbox`,
`UNMASKED_RENDERER_WEBGL`:

| Flags | Renderer reported |
|---|---|
| (none) | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) ...), SwiftShader driver)` (software) |
| `--enable-gpu --ignore-gpu-blocklist` | SwiftShader (software) |
| `--enable-gpu --ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl` | `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)` |
| `--ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl` | the same, NVIDIA |
| `--enable-gpu --ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface` | `ANGLE (NVIDIA, Vulkan 1.4.329 (NVIDIA NVIDIA GeForce RTX 2060 (0x00001F08)), NVIDIA)` |

Chosen: gl-egl (Vulkan lost WebGL contexts with two browsers at once earlier today on the host).

**Without a card** (no `--gpus`), the same gl-egl flags fall back SILENTLY to
`ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL ES 3.2)`; `--disable-software-rasterizer` does not stop that.
The renderer-string check is what makes a missing card fail.

**What `--gpus` adds** (diff of `/proc/self/mountinfo`, `/dev`, capabilities, env, against the same hardened container
without it). `--gpus` makes the toolkit run as a prestart hook in "legacy" mode (it prints `Auto-detected mode as
'legacy'`), which injects the WHOLE driver set whatever the capabilities: `NVIDIA_DRIVER_CAPABILITIES=graphics` and
`--gpus all,capabilities=graphics` both gave exactly the same mounts as the default (libcuda, nvidia-smi, nvoptix,
the Xorg driver modules too). Narrowing it needs a host-side toolkit setting (not done; no sudo).
- devices: `/dev/nvidia0`, `/dev/nvidiactl`, `/dev/nvidia-modeset`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`,
  `/dev/nvidia-caps/`, and the card's DRM nodes `/dev/dri/card1`, `/dev/dri/renderD128` (the job user can open them:
  the toolkit adds groups 44 `video` and 992 `render` to the process);
- files: the driver's libraries, binaries (`nvidia-smi`, `nvidia-persistenced`, `nvidia-cuda-mps-*`,
  `nvidia-debugdump`), firmware, the EGL/GLVND/Vulkan JSON files, `/proc/driver/nvidia/params`;
- **the host's `nvidia-persistenced` socket** at `/run/nvidia-persistenced/socket`, world-writable: a job could
  connect to it (measured: CONNECTED). Hidden with `--tmpfs /run/nvidia-persistenced:ro,nosuid,nodev,noexec,size=1k`
  (then ENOENT), and rendering still works;
- env: `NVIDIA_VISIBLE_DEVICES=void`, `NVIDIA_CTK_LIBCUDA_DIR=...`;
- unchanged: capabilities all 0 (`CapEff/CapPrm/CapBnd 0`), network interfaces `lo` only, no `/tmp/.X11-unix`, no
  `/run/user/*` socket, no docker socket, `/home` is the image's own (empty user folders), root still read-only.
- `--device nvidia.com/gpu=0` (CDI, spec in `/var/run/cdi/nvidia.yaml`) is an alternative with the same set.
- A card that does not exist: `--gpus device=7` fails at `docker run` with `nvidia-container-cli: device error: 7:
  unknown device`; `--device nvidia.com/gpu=7` with `unresolvable CDI devices`.

## Code state

(Nothing changed yet when this was first written; the tree typechecks as it was.)

Plan: `engine/tools/page.mjs` gains mode `gpu` (bundled Chromium + the gl-egl flags; default unchanged);
`worker/page.mjs` refuses in `gpu` mode a renderer that names software or none of `ENGINE_GPU_RENDERER`'s substrings
(default `NVIDIA`); `worker/Dockerfile.gpu` = `worker/Dockerfile` with `ENGINE_BROWSER=gpu` and its own marker;
`lib/host` `StartOptions.gpu` (off by default) adds `--gpus <devices>` and `NVIDIA_DRIVER_CAPABILITIES`, with a
preflight for the nvidia runtime and a clear start failure; `lib/render` mode `sandbox-gpu` (exact value only),
`RENDER_GPU_IMAGE` required in that mode, control-plane check of the recorded renderer.

## Remaining, in order

1. Isolation checks of `--gpus` (mounts, devices, capabilities, no X/Wayland/docker socket/home).
2. Code as planned above; typecheck.
3. Build `viralfarm-worker:gpu-test`; picture check; two and three at once.
4. Measurements; research file; tests; README notes.

## Measurements so far

None yet beyond the renderer strings.

## Images and containers created

None kept. The by-hand probes used `docker run --rm` on `viralfarm-worker:test` (read only; not rebuilt).

## Traps

- `--enable-gpu` alone in headless Linux Chromium still draws in SwiftShader: only `--use-angle=gl-egl` (or vulkan)
  reaches the card. A renderer check is the only way to notice.
- Do not rebuild or retag `viralfarm-worker:test`; another agent's tests run against it.
- The Verifier uses Docker for software renders at the same time: check `docker ps` before calling a timing slow.
