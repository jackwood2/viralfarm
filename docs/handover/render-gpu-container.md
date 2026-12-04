# Handover: the job container on the graphics card (`RENDER_MODE=sandbox-gpu`)

Status: DONE by the Implementer (2026-12-04), uncommitted, awaiting the Orchestrator and a Verifier. Results: `docs/research/render-gpu-container-2026-12-04.md`.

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
`/dev/nvidiactl`, `/dev/nvidia-modeset`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools` (and `/dev/nvidia-caps/`, seen only when the probe ran as root).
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
  and the card's DRM nodes `/dev/dri/card1`, `/dev/dri/renderD128` (the job user can open them:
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

## Code state (uncommitted; `npm run typecheck` clean as of this update)

Done, typechecks:
- `engine/tools/page.mjs`: new `ENGINE_BROWSER` mode `gpu` = Playwright's bundled Chromium, headless, args
  `--enable-gpu --ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl --no-sandbox`. `chrome` and `swiftshader`
  unchanged; only the error text for an unknown mode names `gpu` too.
- `worker/page.mjs`: exports `SOFTWARE_RENDERERS`, `DEFAULT_GPU_RENDERERS` (`NVIDIA`), `gpuRenderers()`
  (reads `ENGINE_GPU_RENDERER`, comma-separated), `gpuRendererProblem(renderer, accepted)`. In `gpu` mode `openFilm`
  refuses (`RenderError('renderer')`) a renderer naming software or none of the accepted substrings, and so does every
  `fresh()` page. Other modes unchanged.
- `worker/identity.mjs`: graphics part also hashes `libnvidia-glcore/eglcore/glsi/gpucomp/glvkspirv/tls` (none exist
  in the software image).
- `worker/index.d.mts`: `Mode` gains `'gpu'`.
- `worker/Dockerfile.gpu` (+ `.dockerignore`): `worker/Dockerfile` plus a header, `ENV ENGINE_BROWSER=gpu` instead of
  `swiftshader`, marker text names `Dockerfile.gpu`. `worker/Dockerfile` itself NOT changed.
- `lib/host/types.ts`: `StartOptions.gpu?: GpuOptions` (`{ devices?: 'all' | '<index>' }`), error code `gpu-unavailable`.
- `lib/host/docker.ts`: `gpuArgs(gpu)` -> `--gpus all,capabilities=graphics` (or `device=N,...`) and
  `--tmpfs /run/nvidia-persistenced:ro,nosuid,nodev,noexec,size=1k,mode=0555`, appended after the `-e` env args,
  before `--entrypoint`; `startArgs(..., stage?, gpu?)` adds them only when `gpu` is given. `checkGpuRuntime()`
  (`docker info` Runtimes must include `nvidia`, else `gpu-unavailable`); a failed `docker run` with gpu whose
  stderr looks like a GPU error becomes `gpu-unavailable`. Exported from `lib/host/index.ts`.
- `lib/render/config.ts`: `RenderMode` adds `sandbox-gpu` (exact value `sandbox-gpu` only); `RenderConfig.gpu`
  (null in other modes) from `RENDER_GPU_IMAGE` (required, no default), `RENDER_GPU_DEVICES` (default all),
  `RENDER_GPU_RENDERER` (default NVIDIA). Unknown-mode message still starts `RENDER_MODE must be`.
- `lib/render/box.ts`: `SandboxBox.start` passes `gpu` through. `lib/render/renderer.ts`: sandbox-gpu starts the box
  with the GPU image, `gpu`, and start env `ENGINE_BROWSER=gpu`, `ENGINE_GPU_RENDERER=...`; `finish()` refuses
  (`error`) if the record's mode is not `gpu` or its renderer fails `gpuRendererProblem`. `lib/render/index.ts`
  exports the new names.

- `tests/render-gpu-container.spec.ts`: written; its 5 Docker-free tests pass (`-t "reached only"`); the 3 Docker+GPU
  tests (isolation, missing card, sandbox-gpu draft through lib/render on Postgres) not yet run.
- `docs/research/render-gpu-container-2026-12-04.md`: started, IN PROGRESS (sections 1, 2, part of 4 written).

- README notes written: `worker/README.md` (ENGINE_BROWSER/ENGINE_GPU_RENDERER rows, "The GPU image"),
  `lib/render/README.md` (settings rows, a sandbox-gpu section, "Not built" line).
- Picture check DONE (research section 3): all 105 frames inside the limits (0.5: 1.83 / 16.3; 0.25: 3.41 / 32.9).
- Two and three at once DONE (research section 5): all fine, no lost contexts, ~1.2 GB card memory each, no slowdown.
- Modal notes DONE (research section 6).

Not done yet: whole draft+final timings through lib/render at 2/4/8 cores (script: scratchpad `measure.mts`, run
with `DATABASE_URL` = vitest.config.ts's local test URL, `npx tsx measure.mts <cpus> <concurrency> draft,final
sandbox-gpu`); running the Docker part of the spec; tests/render-tool.spec.ts; final typecheck. Picture-check script: scratchpad `pic.mjs` = req-tech-39's measureScript over frames 0-104.

## Whole-film timings (lib/render, sandbox-gpu; research section 4)

Draft / final of the sample, running time: 2 cores / 2 browsers 105.0 / 292.5 s; 4/2 97.5 / 274.0 s; 8/4 81.7 / 226.9 s;
8/8 80.5 / 223.4 s. Card busy 5-8 %, memory peak ~3.2 GB at 4 browsers. 60-second film, draft + final, linear
projection: 44 min (8/4) to 57 min (2/2).

## Tests run at the end

- `tests/render-gpu-container.spec.ts`: 8 passed (8).
- `tests/render-tool.spec.ts`: 24 passed (24).
- `tests/req-tech-42.spec.ts`: 6 passed, 1 FAILED, not from this work: the image `viralfarm-worker:test` holds
  `node_modules/@anthropic-ai/claude-agent-sdk/*.mjs|js` and `jose/dist/webapi/key/import.js`, which match the
  credential guard's shapes and are not in that test's allow-list (the package files are not this task's).
- `npm run typecheck`: clean.

## Remaining (not this task's, or not done)

- Nothing of the brief left undone except: a real 15- and 60-second film not rendered (projections only); the
  x264 encode not separated from the totals; nothing tried on Modal.

## Measurements so far

- One 30-frame full-size segment (frames 60-89) via `worker/render.mjs` in the hardened GPU container, 8 cores:
  totalMs 42.6 s, checkMs 9.2 s (SwiftShader 4 cores in worker/README.md: 69.6 s).
- Per frame, frames 60-89, `renderAt` call vs capture (`still()`: GPU finish + read-back + PNG encode), GPU container:

| cores | full: draw / capture ms | 0.5: draw / capture ms |
|---|---|---|
| 2 | 279 / 659 | 274 / 191 |
| 4 | 282 / 650 | 269 / 187 |
| 8 | 281 / 656 | 268 / 187 |

  Cores make no difference to drawing; the full-size capture (PNG encode of 1080x1920) is 70 % of a frame. The draw
  time does not shrink with scale either (CPU-side work in renderAt: motion-blur sub-frames, posing, lettering?).

## Images and containers created

- `viralfarm-worker:gpu-test` (rebuilt 22:4x after the README edit, identity 3508946b307fb734; built from `worker/Dockerfile.gpu`; rebuild after any change in `engine/` or `worker/`:
  `docker build -f worker/Dockerfile.gpu -t viralfarm-worker:gpu-test .`; remove: `docker rmi viralfarm-worker:gpu-test`).
- No containers left (all runs `--rm`). `viralfarm-worker:test` untouched (still 217bf28b2811).

## Traps

- `--enable-gpu` alone in headless Linux Chromium still draws in SwiftShader: only `--use-angle=gl-egl` (or vulkan)
  reaches the card. A renderer check is the only way to notice.
- Do not rebuild or retag `viralfarm-worker:test`; another agent's tests run against it.
- The Verifier uses Docker for software renders at the same time: check `docker ps` before calling a timing slow.
