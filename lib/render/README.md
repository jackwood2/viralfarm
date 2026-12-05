# lib/render: the render tool

REQ-PROD-61, 62 (renderer blocks, charged first), REQ-PROD-71 (checks are reports, only technical faults refuse),
REQ-TECH-33 (frames depend on the time only), REQ-TECH-39 (the draft against the final), DECISIONS-PENDING 80, 81.
lib/runner's `Renderer` (`render_draft`, `render_final`) and `FrameViewer` (`look_at_frames`) on the worker's real
pipeline, in place of lib/runner's stand-ins:

```ts
const { renderer, viewer } = createRenderTools({ db: pool });          // every setting checked here
const runner = createSdkRunner({ gateway, sessions, tools: { renderer, viewer, voice, balanceOf }, ... });
```

## Settings (`./config.ts`)

No product value has a default; a missing or malformed one throws, naming it, when the tool is made.

| Name | Meaning |
|---|---|
| `RENDER_MODE` | `sandbox` (or unset): production. `sandbox-gpu`: the same container with the graphics card, below. `local-gpu-test-only`: TEST-ONLY, below. Anything else throws. |
| `RENDER_GPU_IMAGE` | `sandbox-gpu` only, required there: the GPU worker image (`worker/Dockerfile.gpu`). Ignored in the other modes. |
| `RENDER_GPU_DEVICES` | `sandbox-gpu` only: `all` (default) or one card's index. |
| `RENDER_GPU_RENDERER` | `sandbox-gpu` only: comma-separated substrings, one of which the WebGL renderer must contain (default `NVIDIA`). Software is refused whatever it says. |
| `RENDER_BLOCK_SECONDS` | Whole seconds of running time in one block. Open (REQ-PROD-61). |
| `RENDER_USD_MICROS_PER_SECOND` | What a second of the renderer costs ViralFarm, millionths of a dollar. A block's price is this × the block. |
| `LOOK_MAX_FRAMES` | The most frames one `look_at_frames` returns (1 to 20). lib/runner's tool schema uses it. |
| `RENDER_MAX_CONCURRENT` | Optional, a whole number from 1: the most renders this process runs at once (REQ-TECH-89). Unset: no limit but the card's. |

**Render slots** (`./slots.ts`, REQ-TECH-89): at most `RENDER_MAX_CONCURRENT` renders run at once in this process, and
whatever it says, at most ONE on each graphics card (`sandbox-gpu`: the card `RENDER_GPU_DEVICES` names, `all` taking
every card; `local-gpu-test-only`: every card). Further renders wait in the order they asked, at most
`RENDER_TIMEOUT_MS` and until the turn stops; a render gets its slot BEFORE its block clock starts, so waiting costs
nothing, and one that never gets a slot is refused with nothing charged. Slots are per process: run one worker process
per card (renders in another process are not seen).

The render's own sizes and limits are lib/pipeline's (`FINAL_SCALE`, `DRAFT_CHUNK_FRAMES`, `FINAL_CHUNK_FRAMES`,
`RENDER_CONCURRENCY`, `RENDER_TIMEOUT_MS`, `PROBE_*`, `TIME_CHECK_*`, `MAX_STILL_SECONDS`, `MIN_VIDEO_SECONDS`,
`MAX_VIDEO_SECONDS`, `WORKER_IMAGE`, `JOB_CONTAINER_PREFIX`), the worker's (`DRAFT_SCALE`, `DRAFT_FPS`, `FINAL_FPS`,
the check limits) and lib/host's (`JOB_RENDER_CPUS`, `JOB_RENDER_MEMORY_MB`, ...), read from the same environment.

## What one render guarantees

1. **Nothing is charged for a request that cannot be rendered.** The film must be a `.js` file under `film/`, the
   voice's audio and word timings under `voice/`, no link anywhere in `film/`, the beats in spoken order with word
   indices inside the word timings. Otherwise: refused `error`, nothing charged, nothing started.
2. **Every block is charged before its time begins** (`./blocks.ts`). The box (the job container) is started first,
   empty; a box that cannot start (no card, no image, Docker down: ViralFarm's machine) costs nothing (fix round 6,
   F4). Block 1 is then charged before anything of the film's goes in (refused: the box is removed, nothing ran,
   nothing is charged). Block k + 1 when the running time reaches k × `RENDER_BLOCK_SECONDS`, while the render keeps
   running. Each block is one lib/credits `chargeUpfront`, kind `renderer`, naming the project, priced
   `RENDER_USD_MICROS_PER_SECOND × RENDER_BLOCK_SECONDS`, key `renderer:<render id>:<block>`. No estimate is made
   before a render; unused time in the last block is not returned. A render that finishes is charged exactly
   ceil(running time / block) blocks: blocks missed while a charge was slow or the process was held up are charged
   when the clock next wakes, and the rest when the render ends; a render that ends at the very instant a block
   begins is not charged that block. Draft and final are charged alike.
3. **A refused block stops the render at once.** The paid blocks stay paid; the result is the `credits` refusal (which
   lib/runner turns into the out-of-credits pause); nothing is put in `renders/`. A charge still unanswered 100 ms
   after it was made (a lock held, a slow database) is checked against a plain read of the balance that no lock
   holds up (counting the render's own charges already written): if the balance cannot pay, the render is stopped
   then. A charge unanswered for 15 s (or a block, if longer) stops the render whatever the balance (`error`).
4. **The clock** is monotonic (`performance.now()`), in the process that drives the render, outside any container.
   Running time is the box's lifetime: from the start of the container (or local folder) to its removal, copy-in,
   render, probe and copy-out included. The checks run after, on the control plane, are not charged. The container
   cannot outlive the process that drives it (lib/host's lease and sweep), and its own lifetime is at most the
   render's and the probe's time limits plus ten minutes (or `JOB_RENDER_MAX_SECONDS`, if lower).
   The driver exits the moment it has printed its result, so a worker that fails (an image too old for the mode, a
   page that throws) ends the render and its charges at once.
5. **The film's words are the voice's.** The voice's `<name>.words.json` is copied in as `words.json` beside the
   film's entry, replacing whatever the agent wrote there; the voice's audio is mixed in as the film declares it.
6. **Only a whole file appears in `renders/`.** The video is copied beside its place under a name nothing reads, its
   sha256 checked against the one taken as it left the box, then renamed over `renders/draft.mp4` or
   `renders/final.mp4`. The result carries that path, the sha256, the length in bytes and in seconds, so lib/runner's
   `onToolOutput` reports them to lib/projects. A record `renders/<kind>.json` (film hash, size, frame rate, mode)
   lets a later final in the same workspace find its draft.
7. **Checks are reports; only technical faults refuse** (`./checks.ts`, lib/pipeline's measurements, its thresholds,
   not copies). Refused (`technical`, with each fault named): the video does not play; the wrong size; the wrong
   length (frame count, frame rate, `MIN_VIDEO_SECONDS` / `MAX_VIDEO_SECONDS`); no sound or a silent track (the film
   always declares the voice); frames that depend on what was drawn before (REQ-TECH-33, the worker's time check).
   Reported with where and how much: blank or unchanging picture, bands, still stretches, clipped sound, frame
   geometry, a beat's subject out of frame, no hook text, a shot out of sync with its first word, a declared cut not
   seen, a cut no shot declares, the draft against a full-size render of the same frames, and on a final, the draft
   of the same film files against the final (REQ-TECH-39), with the draft's renderer named when it is not the final's.
   A final whose workspace draft was drawn in another render mode is refused before anything is charged (render the
   draft again): a draft and its final are drawn by the same kind of renderer (F5).
8. **The film's own errors come back readable** (`error`, with the worker's code and message: the page threw, a frame
   timed out, a request outside the page); the blocks it used are charged.

`look_at_frames` (`./viewer.ts`): JPEG frames of the latest draft or final at the asked times, 360 × 640 (a third of
the final each way: every image is model input the creator pays for; the whole picture, the hook text and the
captions stay legible). A time past the end gives the last frame. At most `LOOK_MAX_FRAMES` a request. No credits.

## `RENDER_MODE=sandbox-gpu`: the job container on the graphics card

The same job container as `sandbox` (no network, read-only root, the same user, limits and mounts, the image checks),
started with lib/host's `gpu` option (`--gpus <devices>,capabilities=graphics` and a mask over the host's
`nvidia-persistenced` socket; nothing else) from `RENDER_GPU_IMAGE`, with `ENGINE_BROWSER=gpu` and
`ENGINE_GPU_RENDERER` set for every command in it. Selected only by that exact value. It never falls back to software:
a machine without NVIDIA's container runtime or without the card fails at start (`gpu-unavailable`, the render fails
with nothing drawn); the worker refuses any renderer string that names software or none of the accepted cards, on the
run's page and every fresh page; and the control plane checks the record's renderer and mode again. What `--gpus` adds
to the container, and the measurements: `docs/research/render-gpu-container-2026-12-04.md`.

The renderer every check reads is the browser process's own (DevTools `SystemInfo.getInfo`, the GL renderer with the
driver's version), never the page's `window.engineRenderer`, which the film can assign (F2). The card's memory is
bounded by lib/host's watchdog (`lib/host/gpuwatch.ts`): past the card's memory the NVIDIA driver keeps a film's
textures in host memory the container's limit does not count, so a container's processes on the card are killed
before the card fills (`JOB_GPU_CARD_RESERVE_MB`), and the container destroyed if the host's memory runs low
(`JOB_GPU_HOST_RESERVE_MB`). A render stopped that way fails with the watchdog's note in its message. Measurements:
`docs/research/render-gpu-memory-2026-12-05.md`.

**Who pays when the watchdog stops a render.** The watchdog says whether what it did is provable against the job: the
job's own processes held the most card memory (at fault), or not (another process held the most, the memory per
process could not be read, the host's memory ran low, the card or its processes could not be read). A render the host
stopped through no fault of the film (`hostCaused`) costs its customer nothing: what it paid is given back at once
through lib/credits' `refund` (written by ViralFarm automatically, keyed `render_host_return:<render id>`, so once), the
reply says so and its cost is 0. If the return cannot be written, the reply says it is owed (nothing retries it yet).

**The film's page bounds its own WebGL** (`engine/tools/page.mjs` `gpuGuard`, before any film code): each page counts,
conservatively, what its WebGL calls allocate (textures, buffers, renderbuffers, drawing buffers) and refuses a call
that would take it past `ENGINE_GPU_MAX_MB` (default 1024 MiB, a placeholder; the sample film is counted at about 510
MiB at full size) or a side past 8192 pixels: the film fails readably before the driver is asked. Frames' windows are
refused (another realm's functions are not wrapped). Defence in depth only: native code, or a way around the wrappers,
is not stopped by it; the watchdog is what bounds the card. It reaches a container only in an image built after it.

## TEST-ONLY: `RENDER_MODE=local-gpu-test-only`

**In this mode the agent's film code runs UNSANDBOXED on the machine that runs the tool**: in the system Chrome, on the
graphics card, as the user that runs the tests, with no container, no network fence but the engine page's own, and
no resource limits. It exists to render fast on a developer's machine with a graphics card, and for nothing else.

- It is selected only by that exact value; it is refused when `NODE_ENV=production`.
- A loud warning (`process.emitWarning`, code `VIRALFARM_UNSANDBOXED_RENDER`, and a log entry) when the tool is made
  and at every render.
- Every result is marked: a report `unsandboxed` on every video, `TEST-ONLY, unsandboxed render:` before every
  refusal's message, `unsandboxed: true` in `renders/<kind>.json` and in what `onRendered` reports.
- The page server is the browser's only proxy, loopback included (engine/tools/page.mjs, `chrome` mode): requests the
  page's request fence cannot see (`navigator.sendBeacon`, `fetch` with `keepalive`) reach nothing but that server,
  which serves its own origin only.
- The work folder is `tmp/render-local/<id>/` under the repository (the engine's page serves the repository); the
  processes run in their own process group with a minimal environment (no key, no setting of the control plane's)
  and a throwaway home, and are killed at a stop or the end.

## Not built

- A per-request render size or frame rate: the draft is `DRAFT_SCALE` / `DRAFT_FPS`, the final `FINAL_SCALE` /
  `FINAL_FPS`, for every film.
- Rendering in chunks across several containers or machines (one container per render).
- A charge for `look_at_frames` (it runs on the control plane: no credits).
- The draft against the final across turns: `renders/` is not kept between turns (lib/projects copies only the video
  out), so a final is compared with a draft only when both were made in the same turn.
- An exact bound on unpaid running time: the next block's charge is made at the boundary, while the render runs; if it
  is refused, the render ran for the charge's round trip (at most 100 ms before the balance is read) and the stop
  into a block nobody paid for. While a charge waits on a lock and the balance covers it, the render runs on (up to
  15 s): a concurrent spend in that window can leave that much unpaid.
- Measured token cost of one 360 × 640 frame (no evidence file yet; measure before tuning the size).
- The graphics-card path on a hosted service (Modal): not tried; see the research file's notes.
