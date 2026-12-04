# The render tool on the sample film: running time and blocks (2026-12-04)

Our own measurement, not a third-party claim. lib/render's real renderer (`createRenderTools`) on the engine's
sample film (`engine/films/sample/film.js`: 7 s, three shots), with an audible 6.6 s voice stand-in and the sample's
own word timings. "Running time" is what the block clock charges: the box's lifetime, from the start of the job
container (or local folder) to its removal: copy-in, the sync and cut measurement, the render (frames, the time check,
the encode, the join, the mix), lib/pipeline's page probe, the copy-out. The checks run afterwards on the control plane
are not in it.

Machine: one developer workstation, 16 cores (x86-64), 31 GB, NVIDIA GeForce RTX 2060, Linux, Docker; the worker
image `viralfarm-worker:test` (unchanged by this work); the system Google Chrome 158 for the local mode. Not a cloud
machine: ratios and orders of magnitude, not prices.

| Mode | Settings | Draft (540 × 960, 15 fps, 105 frames) | Final (1080 × 1920, 30 fps, 210 frames) |
|---|---|---|---|
| sandbox, SwiftShader | `JOB_RENDER_CPUS=2`, `RENDER_CONCURRENCY=2`, 4 GB | 533.5 s (76 s per second of film) | not measured (would take well over the 30-minute `RENDER_TIMEOUT_MS`) |
| sandbox, SwiftShader | `JOB_RENDER_CPUS=8`, `RENDER_CONCURRENCY=4`, 8 GB | 205.4 s (29 s per second of film) | 917.3 s (131 s per second of film) |
| local-gpu (TEST-ONLY), RTX 2060 | `RENDER_CONCURRENCY=2` | 97.3 s standalone, 86.3 s in the e2e test (12 to 14 s per second of film) | 272.4 s standalone, 243.8 s in the e2e test (35 to 39 s per second of film) |

Notes on the runs:

- The 2-core draft ran alone (only the database container besides it). The 8-core runs are from
  `tests/render-tool-e2e.spec.ts` (test A) while another agent's single render test (`vf-test-pipeline-*`) was running
  in Docker on the same machine: they may be somewhat slow. The local-gpu numbers are from a standalone run with
  nothing else rendering, and from the e2e test's local-gpu case; the projections use the slower standalone run.
- The renderer strings recorded by the worker: sandbox `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)
  ...), SwiftShader driver)`; local-gpu `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)`.
- In software the final costs about 4.5 times the draft (4 times the pixels, twice the frames, the probe drawing every
  third frame); on the graphics card about 2.8 times.
- Each figure includes fixed costs that do not grow with the film (the container's start, the browser starts of the
  time check and the probe). They were not separated, so the projections below, which scale linearly, overstate
  slightly for long films and understate nothing.

## Blocks a film would cost

Projected linearly from the seconds of running time per second of film above (blocks = ceil(running time / block)).

| Mode | Film | Running time, draft / final | Blocks of 30 s, draft / final | Blocks of 60 s, draft / final |
|---|---|---|---|---|
| sandbox, 8 cores | 15 s | 440 s / 1 966 s | 15 / 66 | 8 / 33 |
| sandbox, 8 cores | 60 s | 1 760 s / 7 863 s | 59 / 263 | 30 / 132 |
| sandbox, 2 cores | 15 s | 1 143 s / not measured | 39 / - | 20 / - |
| sandbox, 2 cores | 60 s | 4 573 s / not measured | 153 / - | 77 / - |
| local-gpu | 15 s | 209 s / 584 s | 7 / 20 | 4 / 10 |
| local-gpu | 60 s | 834 s / 2 335 s | 28 / 78 | 14 / 39 |

## What it shows

- **The production path is slow for finals.** At 8 cores, the final of a 15-second film would run about 33 minutes,
  past lib/pipeline's `RENDER_TIMEOUT_MS` (30 minutes), and a 60-second film's final over two hours. The sample film
  is light; a heavier film is slower. Chunking a final across several containers (not built) or a faster software
  renderer (llvmpipe: `render-benchmark-2026-12-04.md`) are the levers; a graphics card in the container was not tried.
- **Software rendering is roughly 2 to 3.5 times slower than the RTX 2060 here at 8 cores**, and about 5.5 times at 2
  cores (drafts).
- **Doubling cores helps less than linearly with the probe and time check included**: 2 to 8 cores (4 times) made the
  draft 2.6 times faster.
- With blocks of 30 s, a sandbox draft of a 15-second film is about 15 blocks; the block size mostly sets the rounding
  loss on the last block (on average half a block per render).

## How it was measured

- The 2-core draft and the local-gpu draft and final: a throwaway script calling `createRenderTools(...).renderer.render`
  on a workspace holding the sample film, the voice stand-in and the sample's words, on a throwaway database; the
  numbers are the `runningMs` the tool's `onRendered` reports.
- The 8-core draft and final: `tests/render-tool-e2e.spec.ts` test A, which prints the same `runningMs` per render.
