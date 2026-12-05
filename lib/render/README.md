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
| `RENDER_USD_MICROS_PER_SECOND` | Local Docker host only (a placeholder: our own machine has no bill per second): what a second costs, millionths of a dollar; a block is this × the block. Not needed and not used on Modal. |
| Modal's rates (`MODAL_CPU_USD_PER_CORE_SECOND`, `MODAL_MEMORY_USD_PER_GIB_SECOND`, `MODAL_GPU_USD_PER_SECOND`, `MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER`) | When the host is Modal (`JOB_HOST=modal`, or a Modal host passed in): a second costs what the render container asks for (`JOB_RENDER_CPUS`, `JOB_RENDER_MEMORY_MB`, the card `MODAL_GPU`) at these rates (lib/host/price.ts: no defaults; where each rate is quoted from is written there), and a block is that × the block, rounded up to a whole micro-dollar (REQ-TECH-80). |
| `LOOK_MAX_FRAMES` | The most frames one `look_at_frames` returns (1 to 20). lib/runner's tool schema uses it. |
| `RENDER_MAX_CONCURRENT` | Optional, a whole number from 1: the most render containers running at once, counted across every worker process and machine through Postgres (REQ-TECH-89). Unset: no limit but the card's. |
| `RENDER_SLOTS` | `database` (also unset) or `process`: where `RENDER_MAX_CONCURRENT` is counted. |
| `RENDER_SLOT_LEASE_SECONDS`, `RENDER_SLOT_POLL_MS` | The shared count's lease (a crashed holder's slot comes back after it; placeholder 150) and how often a waiter asks again (placeholder 1000). |
| `RENDER_CARD_LOCK_DIR` | The folder of the per-card lock files (lib/host/cardlock.ts); every worker process on the machine must use the same. |

**How many renders at once** (REQ-TECH-89). A render waits, unpaid (before its block clock starts), in this order, for:
(1) this process's slot (`./slots.ts`): one render per shared graphics card (`sandbox-gpu` on a host whose containers
share the machine's cards: the card `RENDER_GPU_DEVICES` names; `local-gpu-test-only`: every card), in the order asked;
(2) the shared count (`./dbslots.ts`, table `render_slot_claims`): at most `RENDER_MAX_CONCURRENT` across every
process and machine, in the order asked; a crashed holder's slot comes back within its lease; a waiter leaves the line
when its turn stops, its time runs out (`RENDER_TIMEOUT_MS`), or its creator can no longer pay the first block (then the
render is refused `credits`, nothing charged); (3) the card's lock (lib/host/cardlock.ts): a kernel lock per card held
by a child process, so a render in ANOTHER worker process on the same machine waits too, and a crashed holder frees it
at once. On a host that gives each container a card of its own (`WorkerHost.cardPerContainer`, Modal) there is no card
to share: only the count limits renders. `RENDER_GPU_DEVICES=all` on a machine with more than one card is refused
(nothing charged): set one card's index (B2 fault 1 of docs/verification/web-and-fixes-2026-12-05.md).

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
   the block's price (above), key `renderer:<render id>:<block>`. No estimate is made
   before a render; unused time in the last block is not returned. A render that finishes is charged exactly
   ceil(running time / block) blocks: blocks missed while a charge was slow or the process was held up are charged
   when the clock next wakes, and the rest when the render ends; a render that ends at the very instant a block
   begins is not charged that block. Draft and final are charged alike.
3. **A refused block stops the render at once.** The paid blocks stay paid; the result is the `credits` refusal (which
   lib/runner turns into the out-of-credits pause); nothing is put in `renders/`. A charge still unanswered 100 ms
   after it was made (a lock held, a slow database) is checked against a plain read of the balance that no lock
   holds up (counting the render's own charges already written): if the balance cannot pay, the render is stopped
   then. A charge unanswered for the smaller of `CONTAINER_MAX_UNCONFIRMED_SECONDS` (default 15, a placeholder) and half
   a block stops the render whatever the balance (`error`): **one rule, shared with lib/commands** (`./blocks.ts`
   `maxUnconfirmedMs`, R-2 of `docs/DECISIONS-REVIEW.md`; `tests/containers-unconfirmed.spec.ts`). With the owner's
   blocks of a minute or more (decision 111) that is 15 s.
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
   always declares the voice); frames that depend on what was drawn before (REQ-TECH-33, the worker's time check);
   a final larger than `VIDEO_MAX_BYTES` (`file_too_large`, REQ-TECH-95; checked only when that setting is set, which
   lib/projects requires anyway), with its size and bitrate told to the agent and that its rendering time was charged
   like any render's (decision 72). A draft is never refused for its size. The final's bitrate itself is capped by the
   worker (`FINAL_MAX_VIDEO_KBPS`, worker/README.md), so this refusal is the backstop for a cap set too high.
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

**Who pays when the host stops a render: the creator, always; the team is told.** Whatever a provider was paid is
charged, whether or not our side was at fault (DECISIONS-PENDING 72, REQ-PROD-58). A render the host stopped on its own
(lib/host's card watchdog, the host's memory under its reserve, Modal preempting or failing the Sandbox) is charged for
the blocks it ran like any other render; NOTHING is given back automatically (the earlier automatic return, keyed
`render_host_return:`, is gone). Instead: the reply names what the host did and says what ran was charged and the team
told; the container's record (`container_runs`, lib/host/records.ts) carries the cause and whether it is provable
against the film (`at_fault`: its own processes held the most of its card, or its own control group held the most of
the host's memory); and ONE alert `render_stopped_by_host` names the creator, the project, the render, the cause,
`atFault` and the credits it cost (`microCredits`, `credits`, `providerCostUsdMicros`, `blocks`), so a person can give
credits back by hand (lib/credits' `refund`, REQ-PROD-64). A container that never started costs nothing (nothing was
paid for) and raises `container_not_started`.

**The in-page WebGL cap is NOT a bound** (B2 fault 4 of docs/verification/web-and-fixes-2026-12-05.md).
`engine/tools/page.mjs` `gpuGuard` counts what a page's WebGL calls allocate and refuses one past `ENGINE_GPU_MAX_MB`.
It cannot be made a bound: it runs in the same JavaScript realm as the film's code, so any film can get round it (the
Verifier did with one line, five ways: replacing `getParameter`, poisoning `Map.prototype.get` or
`Function.prototype.call`, an unwrapped `copyTexImage2D`, deleting textures still attached to framebuffers), and no
browser setting bounds a page's card memory (measured: `--force-gpu-mem-available-mb` has no effect,
docs/research/render-gpu-memory-2026-12-05.md). It is kept only to make an ACCIDENTAL over-allocation by our agent's film
fail readably before the driver is asked (decision 65: the checks exist for accidents, not for a film written to
cheat). Nothing relies on it: the card is bounded by lib/host's watchdog alone, and no limit, price or check of ours
assumes the cap holds.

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
  the shared bound above, 15 s by default): a concurrent spend in that window can leave that much unpaid.
- Measured token cost of one 360 × 640 frame (no evidence file yet; measure before tuning the size).
- Network egress and stored files are not in a render's price (REQ-TECH-80: how they enter it is the owner's open
  decision): render containers have no network; what our side copies out of a Sandbox is not stated by Modal to be
  metered as egress (docs/evidence/provider-costs.md section 3.1).
- The record of a Modal Sandbox that started but whose set-up failed (lib/host throws from `start`): Modal billed its
  few seconds; it has no `container_runs` row (it never reached the render) and nothing is charged for it; it is in
  `MODAL_USAGE_LOG` and Modal's own figures only.
