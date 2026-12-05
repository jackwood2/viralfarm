# The graphics card's memory and the host's: what bounds a job container's textures (2026-12-05)

Fix round 6, F1 of `docs/verification/sandbox-gpu-2026-12-04.md`. Our own measurements on one machine: x86 Linux, NVIDIA
RTX 2060 (6 GB) that also drives the desktop, driver 595.84, NVIDIA Container Toolkit 1.19.1, Docker 29.5, 31 GB RAM;
the image `viralfarm-worker:gpu-test` (Playwright 1.63's Chromium headless shell). Another agent's renders shared the
card during some runs (its GPU processes held about 0.8 GB each), so host-memory numbers carry a few hundred MiB of
noise. Method: a container like lib/host's (no network, read-only root, 1 GB memory limit, `--gpus
all,capabilities=graphics`), a page that allocates 2048 x 2048 RGBA textures in a loop (the Verifier's script), the host's
`MemAvailable` sampled every 0.5 s, the container's `memory.current`, the card's `memory.used`.

## What spills, and when

| Run | Asked | Host MemAvailable fell | cgroup peak | Card used peak |
|---|---|---|---|---|
| ANGLE on GL/EGL (the mode's flags) | 8000 MiB | 5632 MiB | 255 MiB | 5689 MiB |
| ANGLE on Vulkan (`--use-angle=vulkan --enable-features=Vulkan`) | 8000 MiB | 3190 MiB | 233 MiB | 5722 MiB |
| GL/EGL + `--force-gpu-mem-available-mb=512` | 8000 MiB | 5941 MiB | 257 MiB | 5727 MiB |
| GL/EGL, below the card's free memory | 1500 MiB | 381 MiB | 232 MiB | 2868 MiB |
| GL/EGL, just under the card's free memory | 3500 MiB | 736 MiB | 245 MiB | 5409 MiB |

- The driver keeps textures in host memory only once the card is full; below that, the host loses no more than the
  container's own (counted) memory.
- Neither Chrome flag nor the Vulkan backend bounds it (ANGLE on Vulkan falls back to host-visible memory, also not
  counted by the cgroup).
- NVML's per-process "Used GPU Memory" (`nvidia-smi -q -d PIDS`, run on the host) shows the container's Chrome GPU
  process with its host pid, but counts card memory only: it stayed at 3834 MiB while the page held 8000 MiB.
- `/proc/<pid>/cgroup` of that host pid names the container (`docker-<id>.scope`), and `/proc/<pid>/status` NSpid gives
  its pid inside the container: the processes of a given container that hold the card can be found and signalled
  from the host without privileges (as the job's user, through `docker exec`).
- `nvidia-smi --query-gpu=memory.free` answers in about 25 ms (the persistence daemon runs).

## What was chosen: a watchdog that keeps the card from filling (lib/host/gpuwatch.ts)

Every `JOB_GPU_WATCH_MS` (200) it reads each card's free memory and the host's MemAvailable. A card under
`JOB_GPU_CARD_RESERVE_MB` (1024): the processes of the watched containers that hold a card are killed; 3 kills, or 3 s
still under, destroys the container. MemAvailable under `JOB_GPU_HOST_RESERVE_MB` (4096): every watched container is
destroyed. The card unreadable: destroyed. All three numbers are placeholders sized for this machine.

Measured with it (tests/host-orphans-gpu-watch.spec.ts; 1 GB container, asked card free + 3 GB = 8628 MiB): the
watchdog fired with the card at 898 to 996 MiB free (reserve 1024), killed Chrome's GPU process, and the host's
MemAvailable fell by 1182 to 1347 MiB in total (before: 6170 MiB). What happened next, measured with a 4 GB limit so it
could be watched: Chrome restarted its GPU process; the page, in a loop that never yields, did not see its context lost
and kept uploading, and the renderer's shared memory (in `/tmp`: Playwright passes `--disable-dev-shm-usage`) filled
the 1 GB `/tmp`; with a 1 GB container limit the renderer is then killed by the container's own memory limit
("Target crashed"). That memory is counted: the host lost no more than the container's limit.

## Residual

- The memory a film allocates between two looks plus the kill (overshoot measured 30 to 130 MiB under the reserve at
  ~530 MiB/s) must fit in the reserve; a faster allocator or a slower host would spill that much more, briefly.
- Card memory is not bounded per container: one job can take everything above the reserve. Another tenant (a process
  this control plane did not start, the desktop) that fills the card makes the watched containers' processes the ones
  killed. One job per card is the safe use.
- Native code from a renderer exploit could use the card through the kernel driver directly; NVML still lists such a
  process (the watchdog kills whatever of the container's holds a card), but nothing else was measured against it.
- The watchdog runs in the control plane's process: if that process is gone, the lease (lib/host) ends the container.

## Later the same day: acting sooner on a burst (fault 1 of `docs/verification/day2-2026-12-05.md` section 2.2)

The Verifier's burst (`tests/host-verify6-gpu-watch.spec.ts`: textures of the card's free memory plus 3 GB made with
`texStorage2D` in one loop, no upload, 1 GB container) fills the card within one look and then spills at about
6.5 GB/s: the host lost 1.5 to 1.9 GB beyond the container's counted memory (2.8 GB with stalls in the watchdog's
process). Measured on this machine: `nvidia-smi --query-gpu=memory.free` 20 ms, `nvidia-smi -q -d PIDS` 20 ms,
`docker exec <container> true` 50 ms; the watchdog's first look already saw the card at 38 MiB free.

What changed in `lib/host/gpuwatch.ts`: the cards are read by ONE `nvidia-smi -lms 20` kept running (each line acted
on; no process started per look); the kill goes through a shell kept open in the container (`docker exec -i`, as the
job's user), so it no longer waits for a `docker exec`; the look every 20 ms (was 200).

| Burst run (same test, same machine) | Host MemAvailable fell | Container cgroup peak | Not counted (fell - cgroup) |
|---|---|---|---|
| before (Verifier, three runs, and the parent's re-run) | 1722 to 2083 MiB | 192 to 194 MiB | 1530 to 1891 MiB |
| after, 7 runs | 870 to 1098 MiB | 193 to 194 MiB | 676 to 905 MiB |

Residual, stated: about 0.7 to 0.9 GB of host memory beyond the container's limit for one burst on this machine (the
driver's rate times what is left of the delay: the reading, the list of processes, the kill, the process's end). Not
closed. It comes back within about a second. A slower host, a loaded event loop in the process that runs the watchdog,
or a faster driver would make it larger. Two further bounds in front of it, neither measured against this burst
(the Verifier's page is its own, outside the engine): the engine's page counts what a film's WebGL allocates and
refuses past `ENGINE_GPU_MAX_MB` (1024 MiB by default; tested in `tests/engine-fix-day2-gpu-cap.spec.ts`), and one
render per card (lib/render's slots).
