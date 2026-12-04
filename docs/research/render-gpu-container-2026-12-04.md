# The job container on the graphics card (`RENDER_MODE=sandbox-gpu`), 2026-12-04

Complete as of 2026-12-04. Tests: `tests/render-gpu-container.spec.ts`.

Our own measurement, not a third-party claim. Machine: one developer workstation, x86-64 Linux, 16 cores, 31 GB,
NVIDIA GeForce RTX 2060 (6 GB), driver 595.84, Docker 29 with NVIDIA Container Toolkit 1.19.1. Not a cloud machine:
ratios and orders of magnitude, not prices.

## 1. What it took to reach the card from the hardened container

**No library was added.** The worker image (`worker/Dockerfile`, Playwright 1.63 on Ubuntu 24.04) already holds GLVND's
`libEGL.so.1` (`libegl1`, `libglvnd0` 1.7.0) and the Vulkan loader (`libvulkan1` 1.3.275). With `--gpus`, the NVIDIA
runtime hook puts in the driver's own user-space libraries at the host driver's version (`libEGL_nvidia`,
`libGLESv2_nvidia`, `libnvidia-glcore`, `libnvidia-eglcore`, ...), `/usr/share/glvnd/egl_vendor.d/10_nvidia.json` and
`/etc/vulkan/icd.d/nvidia_icd.json`. `worker/Dockerfile.gpu` is `worker/Dockerfile` with `ENGINE_BROWSER=gpu` and its
own marker line; nothing else.

**Chrome flags.** Playwright's bundled Chromium, headless, `--no-sandbox`, in the hardened container (job user 1001,
`--read-only`, `--cap-drop ALL`, `no-new-privileges`, `--network none`) with the card; `UNMASKED_RENDERER_WEBGL`:

| Flags | Renderer |
|---|---|
| none | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) ...), SwiftShader driver)`: software |
| `--enable-gpu --ignore-gpu-blocklist` | SwiftShader: software |
| `--enable-gpu --ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl` | `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)` |
| the same without `--enable-gpu` | the same, NVIDIA |
| `--enable-gpu --ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface` | `ANGLE (NVIDIA, Vulkan 1.4.329 (NVIDIA NVIDIA GeForce RTX 2060 (0x00001F08)), NVIDIA)` |
| gl-egl flags, container WITHOUT the card | `ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL ES 3.2)`: software, no error |
| the same plus `--disable-software-rasterizer` | llvmpipe still: the flag does not stop it |

Chosen: gl-egl (`ENGINE_BROWSER=gpu`, `engine/tools/page.mjs`). Vulkan also reaches the card, but on this machine two
browsers on Vulkan lost their WebGL contexts earlier today. Because Chromium falls back to software silently, the
worker refuses in `gpu` mode any renderer string that names software (SwiftShader, llvmpipe, lavapipe, softpipe,
"software", Subzero) or none of `ENGINE_GPU_RENDERER`'s substrings (default `NVIDIA`), on the run's page and on every
fresh page of the time check (`worker/page.mjs`); lib/render checks the record again on the control plane.

## 2. What `--gpus` adds to the container, and what stays closed

Compared, inside the same hardened container with and without `--gpus all` (mount table, `/dev`, capabilities, env):

- **Devices:** `/dev/nvidia0`, `/dev/nvidiactl`, `/dev/nvidia-modeset`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`,
  and the card's DRM nodes `/dev/dri/card1` and `/dev/dri/renderD128` (`/dev/nvidia-caps/` too, seen only by root). All belong to the one card
  and its driver; no other host device. The hook adds groups `video` (44) and `render` (992) to the container's
  processes, so the job's user can open them.
- **Files:** read-only binds of the driver's libraries (graphics, but also CUDA, OpenCL, NVENC, OptiX: this toolkit
  injects its whole set whatever `capabilities=` or `NVIDIA_DRIVER_CAPABILITIES` say; measured identical), its tools
  (`nvidia-smi`, `nvidia-persistenced`, `nvidia-cuda-mps-*`, `nvidia-debugdump`), firmware, the EGL/GLVND/Vulkan JSON
  files, `/proc/driver/nvidia/params`.
- **One host socket:** `/run/nvidia-persistenced/socket`, world-writable, to the host's `nvidia-persistenced` daemon.
  A job could connect to it (measured: connected). lib/host masks it with an empty read-only tmpfs
  (`--tmpfs /run/nvidia-persistenced:ro,nosuid,nodev,noexec,size=1k,mode=0555`): connect then fails (`ENOENT`) and
  drawing is unaffected.
- **Unchanged:** every Linux capability still dropped (`CapEff`, `CapPrm`, `CapBnd` all 0 for the job's user); network
  interfaces: `lo` only; no `/tmp/.X11-unix`, no Wayland or other socket under `/run/user`, no Docker socket; `/home` is
  the image's own; the root file system still read-only; the same limits, tmpfs mounts, user and seccomp profile.

The arguments lib/host adds with `StartOptions.gpu` (and only then): `--gpus all,capabilities=graphics` (or
`device=N,capabilities=graphics`) and the tmpfs mask above. Without the option `startArgs` returns exactly what it
returned before (tested).

**What the card itself exposes** is the driver's attack surface: the job's code (a film) runs in a browser whose GPU
process talks to the NVIDIA kernel driver through those device nodes. That is more kernel surface than software
drawing, which needs no device at all. Not measured further; an honest residual risk of this mode.

**A machine without the card** fails at start: no NVIDIA runtime in `docker info` gives `gpu-unavailable` before any
container starts; a card that is not there (`--gpus device=7`) fails `docker run` (`nvidia-container-cli: device
error: 7: unknown device`), reported as `gpu-unavailable`. And a container that somehow starts without the card draws
with llvmpipe, which the renderer check refuses.

## 3. The picture: draft against final

Every 15 fps frame of the sample (0 to 104), drawn at full size and at 0.5 and 0.25 in the hardened GPU container
(4 cores), compared with the draft check's own measure (`draftDifference`: 54 x 96 colour blocks, whole-frame mean and
worst 3 x 3-block mean; the same script as `tests/req-tech-39.spec.ts` over all frames). Renderer `ANGLE (NVIDIA
Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)`. No limit was changed.

| Scale | Worst mean (frame) | Limit | Worst local (frame) | Limit | Frames over |
|---|---|---|---|---|---|
| 0.5 | 1.83 (27) | 3 | 16.3 (44) | 30 | none |
| 0.25 | 3.41 (32) | 6 | 32.9 (45) | 60 | none |

The same worst values as the system Chrome 158 on this card outside any container (worker/README.md's table: 1.83 /
16.3 and 3.41 / 32.9): the bundled Chromium 153 in the container draws the same picture by this measure. (Not compared:
pixel identity between the container's frames and the host Chrome's; they are different browser builds, and the join
refuses to mix them anyway.)

## 4. Times

Per frame, frames 60 to 89 of the sample (its fast move, motion blur), in the hardened GPU container: the `renderAt`
call, and the capture (`still()`: the GPU's finish, reading the frame back, encoding a PNG in the browser):

| Cores (`--cpus`) | Full size: draw / capture | Draft 0.5: draw / capture |
|---|---|---|
| 2 | 279 / 659 ms | 274 / 191 ms |
| 4 | 282 / 650 ms | 269 / 187 ms |
| 8 | 281 / 656 ms | 268 / 187 ms |

One 30-frame full-size segment through `worker/render.mjs` (drawing, the sampled time check, the encode), 8 cores:
42.6 s, of which the time check 9.2 s (SwiftShader, 4 cores, the same segment: 69.6 s, worker/README.md).

Whole draft and final of the sample through lib/render (`RenderTool.render`, the block clock's running time: the
container's start to its removal, copy-in, sync and cut measurement, drawing, time check, encode, join, probe,
copy-out), each on a fresh throwaway database, nothing else rendering; `nvidia-smi` sampled every second:

| Mode | Cores / browsers | Draft (105 frames, 540 x 960) | Final (210 frames, 1080 x 1920) | Card memory peak | Card busy, average |
|---|---|---|---|---|---|
| sandbox-gpu | 2 / 2 | 105.0 s (15.0 s per second of film) | 292.5 s (41.8) | 1,902 / 2,050 MiB | 5 / 7 % |
| sandbox-gpu | 4 / 2 | 97.5 s (13.9) | 274.0 s (39.1) | 1,922 / 2,042 MiB | 5 / 7 % |
| sandbox-gpu | 8 / 4 | 81.7 s (11.7) | 226.9 s (32.4) | 2,251 / 3,168 MiB | 7 / 8 % |
| sandbox-gpu | 8 / 8 | 80.5 s (11.5) | 223.4 s (31.9) | 2,262 / 3,188 MiB | 7 / 8 % |

"Browsers" is `RENDER_CONCURRENCY`, the chunks drawn at once in the one container. The sample has only four chunks
in each render (105 draft frames in chunks of 30, 210 final frames in chunks of 60: lib/pipeline's placeholders), so
more than four browsers cannot help it: 8 / 8 is 8 / 4. For comparison, from `render-tool-2026-12-04.md`, the same film: sandbox (SwiftShader),
8 cores / 4 browsers: draft 205.4 s (29), final 917.3 s (131); local-gpu (no container, system Chrome on this card),
2 browsers: draft 97.3 s, final 272.4 s (35 to 39). Both renders came back with the video and only the sample's known
report (`subject_out_of_frame`); the final's draft-against-final comparison raised no report.

## 5. Two and three at once

N hardened GPU containers started together (4 cores and 6 GB each, all on the one RTX 2060), each rendering frames 60
to 119 of the sample at full size through `worker/render.mjs` (drawing, the sampled time check, the encode);
`nvidia-smi` sampled every second (the desktop holds about 180 MiB of the card on its own):

| At once | Each container, wall | Drawn + captured per frame | Time check | Card memory, peak | Card busy, average |
|---|---|---|---|---|---|
| 1 | 79.9 s | 993 ms | 11.7 s | 1,417 MiB | 9 % |
| 2 | 80.3 s, 79.6 s | 976, 978 ms | 12.7, 11.8 s | 2,650 MiB | 11 % |
| 3 | 82.2 s, 81.7 s, 81.4 s | 1,000, 997, 1,001 ms | 12.8, 12.4, 11.9 s | 3,859 MiB | 13 % |

Every container finished, every one on the card (the renderer string checked at every page), no WebGL context lost.
Three at once cost each about 2 % more than one alone: the card is nowhere near busy, and each container takes about
1.2 GB of the card's memory, so on this 6 GB card about four fit. (Earlier today, outside any container, two browsers
on ANGLE's Vulkan backend lost their contexts every time; gl-egl, used here, did not, with two browsers inside one
container either: `RENDER_CONCURRENCY=2` in section 4.)

## 6. For Modal (inference from `docs/evidence/modal-sandboxes.md` section 4 and `docs/DEPLOYMENT.md`; nothing tried there)

What carries over:
- The image: `worker/Dockerfile.gpu` needs nothing installed for the card, so the same image can be pushed to the
  registry Modal pulls from. On Modal the driver's user-space libraries must come from Modal's runtime the way the
  NVIDIA toolkit puts them in here; Modal states only that the driver (610.57.04) and CUDA are installed, not that
  the graphics libraries (`libEGL_nvidia`, `libnvidia-glcore`, `libnvidia-eglcore`), the GLVND vendor file
  `10_nvidia.json` or `NVIDIA_DRIVER_CAPABILITIES` including `graphics` are present. If they are missing, the image
  must carry `libnvidia-gl-<version>` at exactly the host driver's version (Chrome's own write-up did that on Colab),
  which ties the image to Modal's driver.
- The flags (`ENGINE_BROWSER=gpu`: `--use-gl=angle --use-angle=gl-egl`) and the renderer check: on any host the check
  is what tells the card from llvmpipe or SwiftShader, so a Modal run that silently falls back fails loudly here too.
  Accept a different card name with `RENDER_GPU_RENDERER` (Modal's are NVIDIA: T4, L4, A10, ...; `NVIDIA` matches).
- The identity: it hashes the driver's graphics libraries when present, so segments drawn on another driver are not
  joined with ours; a draft and its final must be drawn on the same driver to be compared fairly.

What must be re-checked there:
- Whether gVisor (Modal's only runtime for GPU Sandboxes) passes OpenGL/EGL through at all; the evidence file found
  nothing either way. If gl-egl fails, try `--use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface`
  (the Chrome team's flags), and re-run the two-at-once check for that backend.
- Which device nodes and files Modal's GPU containers expose, and whether a host socket like
  `nvidia-persistenced`'s appears (here it had to be masked).
- Modal runs as root: the drop to a user without rights (DEPLOYMENT.md, step 4) must keep access to the device nodes
  (here the toolkit adds groups `video` and `render`).
- GPU Sandboxes can be preempted (evidence file): a render must be restartable, which the block clock and the
  restart-from-the-beginning rule already assume; a preempted render costs its paid blocks.
- Times: a cloud T4/L4 is not an RTX 2060, and its CPU share differs; re-measure seconds of work per second of film.

## 7. What it means: a 60-second film, and the bottleneck

**Seconds of work per second of film, draft plus final** (the sample, running time as the block clock charges it):

| Mode | Cores / browsers | Draft + final per second of film | 15-second film, draft + final | 60-second film, draft + final |
|---|---|---|---|---|
| sandbox (SwiftShader) | 8 / 4 | 29 + 131 = 160 | 40 min | 2 h 40 min |
| local-gpu (TEST-ONLY, no container) | - / 2 | 14 + 39 = 53 | 13 min | 53 min |
| sandbox-gpu | 2 / 2 | 15.0 + 41.8 = 56.8 | 14 min | 57 min |
| sandbox-gpu | 4 / 2 | 13.9 + 39.1 = 53.0 | 13 min | 53 min |
| sandbox-gpu | 8 / 4 | 11.7 + 32.4 = 44.1 | 11 min | 44 min |

The projections scale the sample's figures linearly, which overstates a longer film: part of every figure is fixed
(the container's start, the sync and cut measurement, opening browsers, the join and mix, lib/pipeline's probe), and a
longer film has more chunks to share among the browsers, which the sample (four chunks) cannot show. Not measured: a
real 15- or 60-second film.

**The answer.** In the container, on this card, a 60-second film's draft plus final is projected at about 44 minutes
with 8 cores and 4 browsers, 53 with 4 cores and 2: under the hour, by a margin that depends on the cores given, as
fast as the unsandboxed local-gpu mode was, and about 3.6 times faster than the software sandbox at the same 8 cores.
Two cautions: the 60-second final alone projects at 32 to 39 minutes, past lib/pipeline's `RENDER_TIMEOUT_MS`
placeholder (30 minutes), which would have to be raised (not changed here); and the margin is thin at 2 cores.

**The bottleneck is not the card.** The card was busy 5 to 13 % on average in every run, and used about 1.2 GB per
container. Per browser, each frame is a serial chain on the processor: the `renderAt` call about 280 ms whatever the
scale and the core count (the page's own work: posing, motion-blur sub-frames, lettering, and the driver submitting
them), then the capture: about 650 ms at full size (the browser reading the frame back and encoding a PNG), 190 ms at
0.5. At full size the capture is about 70 % of a frame. More cores for one browser change nothing (2, 4, 8 cores:
279 / 282 / 281 ms and 659 / 650 / 656 ms); more browsers at once scale almost perfectly (three containers at once
each ran as fast as one alone). So the levers, in order: more chunks drawn at once (`RENDER_CONCURRENCY`, with about
2 cores per browser and about 1.2 GB of card memory each); a cheaper capture than a PNG screenshot (reading the
canvas's pixels raw, or a lossless format quicker to encode: not tried); then the page's own per-frame work. The x264
encode was not separated out; it runs per chunk after the frames are drawn and is inside the totals.
