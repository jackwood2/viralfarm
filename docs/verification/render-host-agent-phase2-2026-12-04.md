# Verification, phase 2: the render fix round, the sandbox, and the agent pieces, 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). I had the code, the first-phase report
(`docs/verification/render-2026-12-04.md`) and the Implementers' commit messages, not their reasoning. I changed
nothing under `worker/`, `engine/` or `lib/`. Scratch work is under `tmp/v2/` (git ignores `tmp/`): logs, the
mutation harness (`mut.mjs`, `mutations.mjs`, one broken copy per mutation under `tmp/v2/m/`), probes
(`fence-probe.mjs`, `cutcal.mjs`, `d42.mjs`, `hostprobe.ts`, `fullrender.ts`). Machine: a developer Mac (Apple
silicon, 11 cores), Chrome on the graphics card for local renders; Docker Desktop (arm64, 11 CPUs, 8 GB) for the
image and the job containers.

## Summary

- **The claims hold as counted.** Render, engine and first-phase Verifier files: 89 of 92 tests pass, and the
  3 failures are the ones the Implementer named. Sandbox: 28 of 28, three times. Agent: 29 of 29, three times.
  That is 117 of 120. `npm run typecheck`: at the start its only 3 errors were in another Verifier's files. At the end of my run it is
  clean, my files included.
- **All nine first-phase faults are fixed** as they were stated. Each one's own test now passes. I renamed those
  tests' titles from "FAULT"/"GAP" to "FIXED in the fix round (was …)", with their assertions unchanged.
- **But the fixes do not close the rows.** I found **15 new numbered faults**, each shown by a test that fails now:
  - render: 11 (N1–N11);
  - sandbox: 2 (N12, N13);
  - agent: 2 (N14, N15).

  There is also one low fence fault: a symbolic link in the film's folder.
- **Mutation testing:**
  - Agent: all 20 mutants were caught.
  - Sandbox: all 21 mutants were caught. One limit, `--memory`, is caught only by reading the container's settings
    back, not by its behavioural test (B4).
- **Rows:**
  - passing: `REQ-TECH-12`, `31`, `32`, `37`, `41`, `44` and `54`;
  - failing: `33`, `34`, `35` (a human decision, 42), `36`, `38`, `39`, `40`, `42`, `43`, `52` and `53`.
- **The guide test:**
  - A fresh agent given only `engine/GUIDE.md` wrote a 6 s, three-shot film with one `continuous` change in 6
    tool runs, with no crash. The first phase took 11 runs and the one before it 7.
  - Its draft (59 s) and final (269 s) rendered through `renderFilm` inside the hardened container, and passed the
  sync and cut checks.
  - In its stills, the middle shot works and the opening does not (section A3).

## A. The render fix round

### A1. Re-running

`npx vitest run` on `tests/req-tech-12`, `31`–`40`, `44`, `render-verify-*`, `engine-*` (log `tmp/v2/run-render.log`):

```
 ❯ tests/render-verify-hostile.spec.ts (11 tests | 2 failed) 33319ms
   × GAP: a film that draws nothing (a blank picture) is refused somewhere in the render
   × GAP: a film that shrinks the page's picture to half its width is refused
 ✓ tests/engine-contract.spec.ts (7 tests) 22132ms
 ✓ tests/req-tech-44.spec.ts (5 tests) 18851ms
 ✓ tests/req-tech-40.spec.ts (7 tests) 11149ms
 ✓ tests/req-tech-36.spec.ts (7 tests) 4371ms
 ✓ tests/req-tech-31.spec.ts (5 tests) 61873ms
 ✓ tests/render-verify-join.spec.ts (5 tests) 9803ms
 ✓ tests/req-tech-34.spec.ts (5 tests) 45594ms
 ✓ tests/req-tech-39.spec.ts (3 tests) 29244ms
 ✓ tests/req-tech-35.spec.ts (4 tests) 10868ms
 ✓ tests/render-verify-chunks.spec.ts (3 tests) 17199ms
 ❯ tests/render-verify-final.spec.ts (3 tests | 1 failed) 13167ms
   × coverage: the voice is not delayed: sound from the first 20 ms, and no silence at the chunk seams
 ✓ tests/req-tech-37.spec.ts (5 tests) 8423ms
 ✓ tests/req-tech-32.spec.ts (3 tests) 15345ms
 ✓ tests/req-tech-38.spec.ts (5 tests) 4702ms
 ✓ tests/req-tech-33.spec.ts (5 tests) 14203ms
 ✓ tests/render-verify-sync.spec.ts (4 tests) 1866ms
 ✓ tests/req-tech-12.spec.ts (1 test) 19626ms
 ✓ tests/engine-verify-request-fence.spec.ts (3 tests) 1814ms
 ✓ tests/engine-verify-shots-shape.spec.ts (1 test) 643ms
 Test Files  2 failed | 18 passed (20)
      Tests  3 failed | 89 passed (92)
   Duration  349.99s
```

- **The image, rebuilt with no cache** (`docker build --no-cache`):
  - It took 15 s. The base layer was already pulled.
  - apt-get would install exactly the 7 pinned packages (`0 upgraded, 7 newly installed`) and nothing else.
  - The build printed `identity: viralfarm-worker arm64 674316565dbfee8b`.
  - `req-tech-44`'s own rebuild gave the same identity, so it is stable across two builds on this machine.

### A2. The nine first-phase faults, re-made

| # | Fault | Re-made | Now |
|---|---|---|---|
| 1 | WebSocket to another address let through | first-phase test; my probe | **fixed** for a page's WebSocket. Not for one opened from a worker (new fault N1) |
| 2 | sampled time check | first-phase `sparse-history` film | **fixed** for that film, whose dependence lands on a keyframe-grid frame. Not for dependence between grid frames, nor for a film that keeps its history across the check's reload (N3, N4) |
| 3 | `join` off the keyframe grid | first-phase test | **fixed** (refused) |
| 4 | corrupted segment joined | first-phase test | **fixed** (hash and a full decode) |
| 5 | record not bound to its file | first-phase test; my "moved record" test | **fixed** against swapping files. Records are not signed, so anyone who writes the record can forge it (N6, low) |
| 6 | image identity a declaration | `req-tech-44`; my commands | **fixed**: the browser, fonts, graphics libraries, ffmpeg, engine and worker are all hashed. It misses a fontconfig file in the job's home (N8). A README change also changes it, which is harmless |
| 7 | sync trusts declared shot times | first-phase `late-shot`; `cut-late` | **fixed** for declared cuts. Marking the shot `continuous` turns the guard off (N9), and an honest cut between similar pictures is refused (N10) |
| 8 | bad word timings accepted | first-phase tests | **fixed** |
| 9 | unpinned packages | `docker build --no-cache` log | **fixed**: all 7 are pinned, and the build fails on an unlisted one |

### A3. New faults (render), most serious first

Each fault is shown by a test that fails now. The new fixtures are in `tests/fixtures/render-verify2/`.

**N1. A worker's WebSocket and a SharedWorker's fetch get out, and the render succeeds (`REQ-TECH-38`).**
- Test: `render-verify2-fence.spec.ts`.
- My probe tried 28 channels, each in its own film rendered by `render()`, with a TCP and UDP listener on a local
  port.
- The listener received `GET /wws HTTP/1.1` from a WebSocket opened inside a dedicated worker, and
  `GET /shared HTTP/1.1` from a SharedWorker's `fetch`. Each arrived twice: once from the run and once from the
  check's reload. The render succeeded both times.
- **Refused, with no bytes reaching the listener:**
  - fetch and XHR;
  - images, scripts, stylesheets, CSS `url()` and fonts;
  - `import()` and `modulepreload`;
  - iframes, including `data:` and `blob:` iframes that fetch;
  - form posts to a new window, and `window.open`;
  - beacons, EventSource and `<a ping>`;
  - a page WebSocket and a dedicated worker's fetch;
  - prefetch, `<video>`, and protocol-relative URLs.
- Iframes, form posts and pop-ups do open a bare TCP connection to the listener (Chrome's speculative socket)
  before the request is refused. No bytes are sent on it.
- Service workers are blocked. dns-prefetch and preconnect to an IP sent nothing.

**N2. WebRTC gets out (`REQ-TECH-38`, decision 35, known).**
- STUN went out over UDP (20 bytes, twice) and TURN over TCP, and the render succeeded.
- Decision 35 already records this. It stays a fault against the row as worded, and only `REQ-TECH-43`'s
  no-network container closes it.

**N3. History dependence between keyframe-grid frames passes every check (`REQ-TECH-33/34`).**
- The film: drawing frames 3 to 6 turns the box red for frames 20 to 25 (fixture `between-grid`).
- The one-piece render passes its checks, and so do four 15-frame chunks.
- Joined, the chunks differ from the one-piece render at frames 19 to 29.
- The Implementer said this case was not proven. It is now proven.

**N4. A film that keeps its history in `sessionStorage` passes the check (`REQ-TECH-33`).**
- The check's "fresh browser" is a `page.reload()` of the same tab, and `sessionStorage` survives a reload.
- The film turns red from the sixth frame a page has drawn (fixture `remembers-across-reload`). It renders in one
  piece with every check passing.
- A really fresh browser draws frame 15 blue, while the segment shows it red.
- Chunked renders of such a film are caught by `join`'s seam comparison. One-chunk films are not: `renderFilm`'s
  default chunk is 2 s, so any film of 2 s or less renders as one chunk.

**N5. Chunks drawn from two versions of the film are joined as one film (`REQ-TECH-34/36`).**
- A record names the film by its path only.
- I rendered frames 0–14, changed `film.js` so the box turns red from 0.6 s, then rendered frames 15–29.
- The seam frame (0.5 s) is unchanged, so the head and tail comparison passes, and `join` accepted the mix.
- This is realistic for a check-and-fix round or a resume that re-renders some chunks. A hash of the film's
  folder in the record would catch it.

**N6. Records are not signed (`REQ-TECH-36`), low.**
- I gave a segment drawn by this Mac's Chrome a record claiming SwiftShader, a made-up image identity and no time
  check, and `join` accepted it.
- I gave frames 45–59 the record of frames 15–29 with only its hash recomputed, and it was joined as 15–29.
- **Does it matter under `REQ-TECH-13`?** Only a little.
  - Whoever can write the record can also write the frames. The job's own agent runs in the same container as
    the render, so it could draw any pictures anyway.
  - Forging gives an attacker nothing beyond its own film. It does not reach other jobs or secrets, and the join
    can refuse records only on what they say.
  - It does matter if records ever come from workers less trusted than the joiner, or are used as proof of where
    something was drawn. The record is an integrity check against accidents, not a security boundary.

**N7. Draft and final can show different things (`REQ-TECH-39`).**
- The page's viewport is the drawing size, so a film that lays out by `window.innerWidth` shows a red box in the
  final and a blue ball in the draft (fixture `reads-viewport`). Both render.
- The mean luma difference, draft against the final shrunk to the same size:
  - this film: 12.5;
  - the sample at 1.0 s (the control): 2.4.
- The check stage is to inspect the draft (the row), and nothing compares the two.
- Shots, film length, lettering boxes (within 3 px) and thing boxes are identical at scale 1 and 0.5 for the
  sample (coverage test).

**N8. The image identity misses a fontconfig file in the job's home (`REQ-TECH-36/44`).**
- In the image, as the job's user, I wrote `/tmp/.config/fontconfig/fonts.conf` (`HOME=/tmp` is writable) to turn
  off antialiasing.
- The same frame then hashed differently, with the identity unchanged (`674316565dbfee8b`). Test:
  `render-verify2-identity.spec.ts`, which needs Docker.
- Only the job's own film is affected.

**N9. `continuous` switches the cut guard off (`REQ-TECH-40`, decision 43).**
- This is the first phase's late-cut film with its shot marked `continuous` (fixture `continuous-dodge`): the
  picture changes at 1.3 s, and the beat is declared at 1.0 s.
- It renders, and the sync report shows offset 0.
- Decision 43 accepts that no measurement can find where such a scene begins. Still, nothing even checks that a
  `continuous` shot has no hard cut near its beat.

**N10. The cut guard's absolute threshold refuses honest cuts between similar pictures (`REQ-TECH-40`).**
- Calibration, using the guard's own measure on each film (`tmp/v2/cutcal.mjs`, `tmp/v2/cutcal.out`):

  | Film, scale @ fps | Declared cut: before / at / after | Largest other change | Median | False cut would pass at |
  |---|---|---|---|---|
  | sample 1 @ 30 | `land` 13.8 / **74.1** / 24.8 | 39.2 | 19.3 | none |
  | sample 0.5 @ 15 (draft) | `land` 20.3 / **73.9** / 35.0 | 49.9 | 28.9 | none |
  | guide-test-2 1 @ 30 | `pass` 6.1 / **31.0** / 7.3 | 11.0 | 7.4 | none |
  | guide-test-2 0.5 @ 15 | `pass` 10.1 / **31.3** / 10.5 | 14.4 | 11.1 | none |
  | guide-test-3 0.5 @ 15 | `rise` 20.5 / **47.5** / 20.8 | 28.0 | 16.1 | none |
  | cut-late honest 0.5 @ 15 | `two` 0.23 / **29.1** / 0.22 | 0.23 | 0.23 | none |
  | similar-cut 1 @ 30 | `closer` 0.14 / **8.06** / 0.14 | 0.15 | 0.14 | none |
  | similar-cut-tight 0.5 @ 15 | `closer` 0.26 / **3.79** / 0.27 | 0.29 | 0.27 | none |

- **What holds:** the ratio test (1.5×) never let a false cut through. On no film would a cut declared at a
  non-cut frame pass, even the sample's fast motion-blurred move (median change 29 at the draft rate).
- **The fault:** the absolute floor, `CUT_MIN_CHANGE` = 8, refuses `similar-cut-tight`, an honest cut that is 14
  times the motion around it. `similar-cut` passes by 0.06.
- **A side observation:** at full size the sample's own `continuous` move into `rise` (36 against 19) would pass
  as a cut, so the measure cannot tell a motion-blur switch from a cut.
- The thresholds were calibrated on three films, and the change measure depends on the picture's contrast, not on
  how much the shot changed.

**N11. A tiny scale is accepted and then fails with the browser tool's own error, minor (`REQ-TECH-32`).**
- `scale: 0.0009` passes input validation and then fails with `page.screenshot: Expected options.clip.width to
  be greater than 0`, with no `RenderError` code.
- Odd scales (0.3342592, 0.37, 0.123) give even sizes (360 × 642, 400 × 710, 132 × 236), and each passes its own
  time check.

### A4. The time check's cost

Measured on the sample, one 2-second chunk:

| Render | Frames | Total | Drawing | Fresh-page redraws | Everything else |
|---|---|---|---|---|---|
| scale 0.5 @ 15 fps | 30 | 6.3 s | 3.7 s | 3 (tail, sample, grid) | 2.6 s (42%) |
| scale 1 @ 30 fps | 60 | 30.3 s | 23.0 s | 5 (tail, sample, 3 grid) | 7.3 s (24%) |

"Everything else" is page opens, reloads, the redraws, comparisons and the encode, so it is an upper bound on the
check's own cost. For a draft, the check costs about as much again as the drawing of a chunk's keyframes.

### A5. The final file and decision 42

**The file.** `ffprobe` and a full decode (`-v warning -xerror`, nothing printed) of a 3-chunk join showed:
- no `elst` box;
- `moov` before `mdat`;
- video and audio both starting at 0, each lasting 1.500 s;
- H.264 High with `has_b_frames=2`, and AAC LC.
- **Closed GOP:** no packet after a keyframe is shown before it. Keyframes fall at packets 0, 15 and 30.

**What the listener gets (decision 42), measured.**
- The voice was made of 2 ms clicks at 0, 5, 10, 15, 20, 25, 30, 50, 100, 500 and 1000 ms (test
  `render-verify2-audio.spec.ts`; also `tmp/v2/d42/report.json`).

| Decoder | As built (no edit list, voice advanced 1,024 samples) | Same voice with an edit list (ffmpeg default) | No edit list, not advanced |
|---|---|---|---|
| ffmpeg (and Chrome's `decodeAudioData`, which matched to 0.1 ms) | clicks before 21.3 ms **lost**; every click from 25 ms on **exactly on time** | all on time, none lost | all **21.3 ms late**, none lost |
| Apple (`afconvert`: the AudioToolbox used by QuickTime and iOS) | everything **44 ms early**; the first **65 ms** lost (0 to 30 ms gone; 50 heard at 6) | all on time, none lost | everything 22.7 ms early; the first 22.7 ms lost |

**The trade, plainly:**
- With no edit list, no single file is right for both decoder families. ffmpeg-based decoders assume no priming,
  and Apple's assume 2,112 samples.
- **As built,** ffmpeg-based players hear everything from 21.3 ms on exactly in time and lose the first 21.3 ms.
  Apple players hear everything 44 ms early and lose the first 65 ms.
- **"Play the whole voice 21 ms late"** (the other alternative in decision 42): ffmpeg loses nothing and is
  21.3 ms late, which is inside `SYNC_TOLERANCE_MS` (100). Apple loses the first 22.7 ms and is 22.7 ms early.
- **Keeping edit lists** is exact everywhere I measured. But Meta's container rule says "no edit lists", and
  YouTube advises the same (evidence file).
- What decides it is which decoder each platform uses when it ingests the upload. They all re-encode, and I have
  no evidence of which decoder they use.
- A TTS voice usually starts with some silence, in which case nothing audible is lost either way. That is my
  assumption, and I did not measure it for the chosen provider.

**The failing first-phase test.**
- "Sound from the first 20 ms" asserts exactly what the as-built choice gives up. It should be **rewritten once the
  humans choose**:
  - If decision 42 stands: assert that every onset from `AAC_PRIMING` samples on is within 0.1 ms of its time,
    and that at most `AAC_PRIMING` samples are lost. `render-verify2-audio.spec.ts` already asserts this as built.
  - If "21 ms late" is chosen: assert that nothing is lost and the offset is at most 22 ms.
- Until then I left it failing. It is the only reason `REQ-TECH-35` stays failing.

### A6. The guide, once more (`tmp/guide-test-3/`)

**The test.** A fresh subagent was given only `engine/GUIDE.md`. It confirmed it read no other file under
`engine/`.
- It wrote "What if your car hit a bump and never came down?":
  - 6.1 s long;
  - shot `bump` at 0;
  - shot `rise` at 2.3 s, a cut;
  - shot `city` at 4.05 s, `continuous`;
  - a hook, an ALTITUDE readout and word captions;
  - `the car` marked as a thing.
- It took **6 runs** (4 still runs and 2 check runs). None crashed, and every check passed at the first try and at
  `--step 0.1`. The first phase took 11 runs, and the test before it 7.

**Gaps it reported, most costly first:**
1. The framing arithmetic covers only a level side-on view, not a camera rising with or looking down at a subject.
2. It does not allow a margin for a rotated or angled subject.
3. It does not say whether `check.mjs` tests the cuts and `continuous` changes. It does not: only `renderFilm`
   does, so a guide user cannot know before the render whether a cut will pass N10's threshold.
4. It does not say where `words.json` comes from before there is a voice.
5. It does not say where to run the tools from: `--out` is a file path, while `--film` is a URL path.
6. Smaller points:
   - the argument types of `E.ground`;
   - which occurrence `words.at` returns for a repeated word;
   - whether `L.readout`'s alpha is optional;
   - whether cars and palms already have outlines.

**Through the pipeline, in the hardened container** (`tmp/v2/fullrender.ts`; beats `bump`@word 0, `rise`@9,
`city`@15):
- The draft and the final both rendered, and the sync and cut checks passed.
- The cut into `rise` measured 47.5 against about 20 around it.
- The `continuous` change into `city` was not checked, as decision 43 provides.
- Details in section B5.

**My own look at its stills** (0.0, 3.6 and 5.9 s), by the guide's rules:
- **The middle shot is good.** The low angle, the car tilting past the rooftops, the readout and the yellow
  caption all work.
- **The opening fails rule 1 in practice.**
  - On frame one the car is only just off the road and reads as a car driving.
  - The bottom 45% of the frame is empty green field.
  - The hook's lettering sits over palm fronds.
- **The end is a slow drift** over a dense city, not the biggest moment.
- In short: a watchable middle and a weak opening. The tools passed it, because nothing in them measures "the idea
  on frame one" or empty space.

## B. The sandbox (`lib/host/`)

### B4. Re-running, row by row, and mutation

`tests/req-tech-41`, `42`, `43` passed three times in a row, 28 of 28 each time (logs `tmp/v2/run-host-{1,2,3}.log`,
about 82 s each). In the hardened container the sample's frames 99–100 took 28.6 s at 4.8 s a frame (2 CPUs).

Mutation: each mutant is a broken copy under `tmp/v2/m/<name>/`, run against all three files (logs
`tmp/v2/mut-h-*.log`). **All 21 were caught.**

| Mutant | Failed | Caught by (first tests) |
|---|---|---|
| no `--network none` | 1 | 43: DNS, internet, metadata, host, gateway, IPv6 |
| no `--read-only` | 3 | 43: cannot write outside the work folder; 41: nothing survives |
| no `--cap-drop ALL` | 1 | 43: no capabilities |
| no `no-new-privileges` | 1 | 43: no new privileges |
| container's own processes not `nobody` | 1 | 43: user checks |
| job commands run as root | 14 | 43 and 41, widely |
| no `--cpus` | 2 | 43: configured limits; the measured processor share |
| no `--memory` | 1 | 43: configured limits only |
| no `--pids-limit` | 2 | 43: configured limits; the fork bomb |
| no `--shm-size` | 2 | 43: configured limits; filling `/dev/shm` |
| work folder with no size | 2 | 43: configured limits; filling the disk |
| `/tmp` with no size | 2 | 43: configured limits; filling the disk |
| no total time (`sleep infinity`) | 2 | 43: configured limits; the total-time test |
| a time limit that kills only the command | 2 | 43: the fork bomb at its time limit; the escaped process |
| the environment guard off (names and values) | 2 | 42: start environment; command environment |
| the files guard off (copy-in) | 1 | 42: a file copied in |
| tar reader accepts links | 3 | 41: symbolic and hard links in the work folder, crafted archives |
| saving follows links | 1 | 41: saving never follows a link |
| `-e NAME` with no value | 9 | 41 and 42: the variables passed are missing |
| copy-out does not stop the job's processes first | 7 | 43 and 41: processes left writing |
| a non-empty allow-list pretended | 1 | 43: the allow-list refusal |

**Caveats, by mutant:**
- **`--memory`** is caught only by the test that reads the container's settings back. Its behavioural test (a job
  allocating past its limit is killed) still passed without the flag, because the default memory is the whole
  virtual machine and the test's allocation fits there.
- **The other limits** are each caught both by the settings check and by a behavioural test.

**Row by row:**
- **`REQ-TECH-41`:** the tests prove it as worded:
  - an empty work folder;
  - copy in, change, copy out of exactly the changed files;
  - a stray file absent from the next container;
  - links, pipes and crafted archives refused.
- **`REQ-TECH-42`:** the tests prove the "holds no credential" half for the real image. The gateway half is not
  built, and N13 shows a route the guard does not cover.
- **`REQ-TECH-43`:**
  - no network, no root, and every limit configured and stopping the offender;
  - an allow-list with entries is refused rather than faked.
  - N12 shows that the disk limit does not bound what reaches the control plane.

### B5. Attacks as the job's code

**Whole films through `renderFilm`, inside the hardened container, at the default limits** (2 CPUs, 4 GiB memory,
1 GiB `/dev/shm`, 3,600 s total; `--concurrency 2`; `tmp/v2/fullrender.ts`):

| Film | Kind | Result | Time | Peak memory (cgroup `memory.peak`) |
|---|---|---|---|---|
| sample, 7.0 s | draft (540 × 960, 15 fps, 105 frames) | ok | 102 s | 1,131 MiB |
| guide-test-3, 6.1 s | draft (92 frames) | ok | 59 s | 1,219 MiB |
| sample, 7.0 s | final (1080 × 1920, 30 fps, 210 frames) | ok | 488 s | **3,165 MiB** of 4,096 |
| guide-test-3, 6.1 s | final (183 frames) | ok | 269 s | 2,662 MiB |

**The final files:**
- Both were copied out through `copyOut` and decode cleanly with `-xerror`.
- Neither has an `elst` box, and both have `moov` first.
- Video and audio both start at 0 with equal durations (7.000 s; 6.100 s).
- They are H.264 High, `yuv420p`, AAC LC.
- Sizes: 15.7 MB (sample) and 9.0 MB.

**Two warnings, from these numbers** (the limits are placeholders):
1. **Total time.** At the sample's rate (about 70 s of render per second of film, the two finals running side by
   side), a 60 s final would take about 70 minutes. That is over the 3,600 s total time, so a full-length film
   would be killed.
2. **Memory.** The final's peak, 3.1 GiB, is 77% of the 4 GiB limit with two browsers.

**Faults:**

**N12. A sparse file makes copy-out hand the control plane gigabytes (`REQ-TECH-41/43`).**
- Test: `host-verify-attacks.spec.ts`. `truncate -s 1900M big.bin` takes no space in the 1 GiB work folder.
- `copyOut()` read it through `tar` (no `--sparse`) and returned 1,900 MiB of zeros as a changed file. The control
  plane's resident memory went from 63 to 2,055 MiB, with a process maximum of 5.1 GB.
- A 3 GB sparse file is refused (`copy-out-too-large`), but only after the control plane has buffered about 2.3 GiB.
- The only bound is `JOB_COPY_OUT_MAX_MB` (2,048), not the work folder's size. A few jobs doing this at once would
  exhaust the control plane's memory.
- Fixes to consider: tar with `--sparse` and refuse sparse entries, check `du` against the limit first, stream
  rather than buffer, and set the cap from `workDiskMb`.

**N13. A credential in the image's settings reaches the container (`REQ-TECH-42`).**
- An image `FROM` the worker image with `ENV ANTHROPIC_API_KEY=sk-ant-…` and a label holding it was started by
  `DockerHost.start` with no complaint, and `printenv` inside showed the key.
- The guard checks what the control plane passes (environment, arguments, input, files). It never checks the image
  it is told to run (`docker image inspect` for env, labels and history).
- `lib/host/index.ts` item 6 promises "No credential in the image". The worker image built from the repository has
  none (I inspected its environment and labels), so this is a missing guard, not a leak today.
- The row's second half is not built either: paid calls through the control plane's gateway.

**Attacks that held** (passing tests in `host-verify-attacks.spec.ts`, and probes):
- **Breaking out of the user:**
  - nothing set-user-id is writable;
  - `/proc/sys`, `/proc/sysrq-trigger` and `/sys` are read-only;
  - there is no Docker socket, no `/dev/kmsg` and only Docker's default devices;
  - `mknod` and `unshare` fail;
  - all capabilities are 0, `NoNewPrivs` is 1 and seccomp is in filter mode.
- **Special files:**
  - a socket in the work folder is skipped by tar (copy-out succeeds without it);
  - pipes and links are refused (the Implementer's tests).
- **Stubborn processes:**
  - a signal-ignoring writer and a running fork bomb are both stopped by copy-out's `kill -9 -1` before tar reads;
  - the file stops growing after copy-out, and 6 processes are left (init, the timer, the shell).
- **Floods:**
  - 200,000 tiny files copy out in 2.9 s (peak about 370 MiB in the control plane);
  - a 3 GB stdout flood is cut at 16 MiB with no growth in the control plane's memory. It cost the control plane
    about 4 s of CPU over 14 s.
- **Neighbours:**
  - a second job sees none of the first's processes, `/dev/shm` or `/tmp`;
  - its network interfaces carry no traffic.
  - **Side channel:** `/proc/loadavg` and `/proc/meminfo` are the whole machine's, so a job can see that others are
    busy. This is low severity, and common to Docker without LXCFS.
- **Not reproduced:**
  - I did not get a symlink swapped while copy-out reads, or a file changing size while it is read. Every job
    process is killed before tar runs, and nothing I tried survived `kill -9 -1`.
  - No caller passes `stopProcesses: false`. If one does, both races are open.

### B6. Is `lib/host/index.ts`'s list of guarantees complete?

**What the local host enforces that the list does not ask of a hosted one:**
- private IPC and shared memory;
- no core dumps;
- the image used as built (`--pull never`, so never a tag fetched at run time);
- a cap on what one copy-out may bring back, and on a command's output;
- killing the job's processes before copy-out (the list's item 8 covers only the time limit);
- tmpfs counted against the memory limit.

**What it should add, against `REQ-TECH-13`, `41`–`43` and what I found:**
- (a) Copy-out is bounded by the work folder's real size, sparse files included, and the control plane never
  buffers more than that (N12).
- (b) The image is checked for credentials in its environment, labels and history, and is pinned by digest (N13).
- (c) Because Chromium's own sandbox is off (decision 40), the container is the only boundary. The host's
  isolation must stand on its own against hostile code, so a micro-VM or gVisor-class isolation should be judged
  under `A4`, not only "a container".
- (d) Machine-wide information (load, memory) is not exposed, or this is accepted in writing.
- (e) When an allow-list is used (decision 39's gateway), it is enforced below the container, and covers UDP and
  WebRTC's STUN/TURN as well as TCP (N2).

## C. The agent pieces (`lib/agent/`)

### C7. Re-running, row by row, and mutation

- **The tests:** 29 of 29 passed three times (about 0.8 s each run).
  - `REQ-TECH-52`: the stand-in reports cumulative usage and ends in each of the four outcomes.
  - `REQ-TECH-53`: the reservation equals the computed worst case, the runner stops at either ceiling, and 2,000
    random scripts never cost more than the worst case.
  - `REQ-TECH-54`: every rule in the row is tested.
- **Mutation:** all **20 of 20** mutants were caught (`tmp/v2/mut-a-*.log`):

  | Mutant | Caught by |
  |---|---|
  | every token at the input rate | 53: worst case, reservation, random scripts |
  | cache-write prices ignored | 53: worst case (the dearer cache-write case) |
  | a round may start past the round ceiling | 53 round test, random scripts; 52 `ceiling_reached` rounds |
  | the token ceiling exceeded by one round | 53 token test, random scripts |
  | token check `>` instead of `>=` | 53 token test (exactly at the ceiling) |
  | worst case rounded down | 53 worst case, reservation |
  | `{beats: [...]}` accepted | 54 |
  | each of: no hook / two hooks / hook not first / no cta / two ctas / cta not last / no body / min / max / any type / empty text / any length / empty list | 54, each by its own test |

### C8. Is the worst case a true upper bound?

- **The constants, digit by digit:**
  - All 25 constants in `lib/agent/prices.ts` match `docs/evidence/provider-prices.md` section 1.1 (my test).
  - The cache-read figures agree with the evidence's own multipliers (0.025× for Fable 5.2, 0.05× for Opus and
    Sonnet 5.5).
- **Arithmetic:**
  - The worst case is computed in `BigInt` and rounded up.
  - A ceiling whose cost exceeds a safe integer throws rather than wrapping. The largest safe one is exact (my
    test).
  - The reservation's credits are rounded up again by the ledger.

**N14. The long-prompt Haiku tier breaks the bound (`REQ-TECH-53`).**
- `loadAgentConfig` accepts `AGENT_MODEL=claude-haiku-5-5` (the short-prompt entry) with the default `scene_code`
  ceiling of 400,000 tokens.
- One call within the ceilings, a 150,000-token prompt and 100,000 tokens out, is billed at the over-100,000 tier
  (evidence 1.3).
- That bill is 325,000 µ$ against 200,000 µ$ reserved.
- The code's comment tells the caller to pick the tier, but nothing enforces it.

**N15. The stand-in that proves the bound cuts a prompt short, which a real call cannot do (`REQ-TECH-53`).**
- When a round's prompt is larger than what is left, `ScriptedRunner` bills part of it: 300 of 1,500 input tokens
  (test).
- A provider bills the whole prompt or none of it. So the 2,000-script test proves the bound only for a runner that
  never sends a prompt larger than what is left.
- That needs the prompt's size before each call (counted, or estimated from above), which the interface does not
  provide.

**Other routes that escape the bound, as documented rather than tested** (there is no runner to test them on):
- the 1.1× US-only multiplier (documented as an assumption);
- fast mode (Fable 5.2 $80 output, Opus 5.5 $40), which costs more than the table's dearest rate;
- web search at $10 per 1,000 searches, and Managed Agents session time at $0.08 an hour. These are not tokens at
  all and are outside the formula.

Tool-use overhead tokens are billed as input, so they are inside the bound if the runner counts them.

**Decision 30, the two readings.**
- **What the code implements:** `REQ-TECH-53`'s reading. One ceiling caps the sum of every billed token kind over
  the whole stage, and every token is priced at the dearest kind.
- **`REQ-PROD-44`'s wording** is per call: "input tokens plus `max_tokens` at the provider's rates".
- **The code's figure is never below `PROD-44`'s** for any split. So `PROD-44`'s guarantee (never exceed the cap)
  is not violated, but its formula is not the one used. Neither row is violated in effect.
- Both rows assume a token is the only cost, and that assumption fails for search, session time and fast mode.

### C9. Is the runner interface enough for decision 39?

Under decision 39 the tools run in a no-network container that the control plane drives. A real runner needs things
`RunRequest` and `RunEnd` do not carry:
1. **A handle to the job's container** (`JobContainer`: run, copy in and out) in place of a `workDir` path, plus a
   time limit for each tool call.
2. **The stage's inputs:**
   - the idea, the approved timeline, a revision's text;
   - the model, its price entry and tier, and the inference region;
   - only `stage`, `workDir`, `guide` and `ceilings` exist today.
3. **The token count of the next prompt** (or a hook to refuse a call whose prompt plus `max_tokens` exceeds what
   is left). Without it the token ceiling cannot be honoured (N15).
4. **A usage record per provider call:**
   - attempt id, provider, units, the 5-minute and 1-hour cache writes kept apart, and non-token units;
   - `REQ-TECH-24`'s cost log needs this, and `onUsage` gives only a running total.
5. **Cancellation** (an `AbortSignal`) for a lost lease (`REQ-TECH-47`) or a discarded job.
6. **State to resume from** across attempts (`REQ-PROD-49`).
7. **The gateway's reservation check before each paid call** (`REQ-TECH-42`), which the runner must go through
   rather than around.

## Row verdicts (written to `docs/RTM.md`)

| REQ-ID | Status | Why |
|---|---|---|
| `REQ-TECH-12` | passing | Re-ran it, and the full film renders through `renderFilm` in the container (B5). |
| `REQ-TECH-31` | passing | Format, closed GOP, no edit lists, both streams at 0, clean decode, index first. The length bounds now cite `docs/evidence/platform-upload-limits.md`. Audio is 192 kb/s against Ayrshare's quoted Instagram "128kbps" (not a row requirement). |
| `REQ-TECH-32` | passing | Re-ran it. N11 is input classification, not the row's wording. |
| `REQ-TECH-33` | failing | N3, N4 |
| `REQ-TECH-34` | failing | N3, N5 |
| `REQ-TECH-35` | failing | Only decision 42, a human choice (A5). The behaviour is otherwise met. |
| `REQ-TECH-36` | failing | N5, N8; N6 (low) |
| `REQ-TECH-37` | passing | Re-ran it. No new fault. |
| `REQ-TECH-38` | failing | N1, N2, and a symbolic link in the film's folder serves a file outside it (`render-verify2-fence.spec.ts`; low inside the container, whose job can read those files anyway). |
| `REQ-TECH-39` | failing | N7, and the check-then-final half is still not built (`REQ-PROD-55`). |
| `REQ-TECH-40` | failing | N9, N10 |
| `REQ-TECH-41` | passing | RTM test re-run three times. Copy-in and copy-out semantics hold under every attack I made. N12 is a limit fault, filed under 43. |
| `REQ-TECH-42` | failing | N13, and the gateway half is not built. |
| `REQ-TECH-43` | failing | N12 |
| `REQ-TECH-44` | passing | Rebuilt with no cache. Every package is pinned and enforced. Two containers draw identical frames. |
| `REQ-TECH-52` | failing | The interface and stand-in pass, but the row names a real Claude runner as the second implementation, and none exists. The interface also lacks what C9 lists. |
| `REQ-TECH-53` | failing | N14, N15 |
| `REQ-TECH-54` | passing | 12 tests; all 13 timeline mutants (and `{beats}`) caught; no fault found. |

## What I could not check

- **Other machines:** an x86 machine and the real hosted worker (`A4`). Everything ran on one Mac under Docker
  Desktop (arm64).
- **Sound:** nothing was listened to. Section A5 is decoded samples from ffmpeg, Chrome and Apple's AudioToolbox.
- **Playback and upload:** no phone playback and no upload to any platform. Which decoder each platform uses on
  ingest is unknown.
- **The image from a cold start:** the base image layer was already pulled.
- **A real model call or a real runner** (none is built). The price figures are compared with the evidence file
  only, not with the live pricing page.
- **The races in B5** that the kill-before-copy closes, in the case where a process survives `kill -9 -1`. I found
  no such process.
- **The renders' sound and motion as a viewer would see them:** I looked at stills only.

## Files added or changed by this Verifier

| File | Failing now (faults) | Passing (coverage) |
|---|---|---|
| `tests/render-verify2-fence.spec.ts` | 4: N1 (×2), N2, symbolic link | 3 |
| `tests/render-verify2-time.spec.ts` | 2: N3, N4 | 2 (incl. cost) |
| `tests/render-verify2-join.spec.ts` | 2: N6, N5 | 3 |
| `tests/render-verify2-cuts.spec.ts` | 3: N9, N10, N7 | 2 |
| `tests/render-verify2-identity.spec.ts` (Docker) | 1: N8 | 1 |
| `tests/render-verify2-scale.spec.ts` | 1: N11 | 2 |
| `tests/render-verify2-audio.spec.ts` | none | 2 (decision 42 as built; Apple reported) |
| `tests/host-verify-attacks.spec.ts` (Docker) | 2: N12, N13 | 4 |
| `tests/agent-verify-bound.spec.ts` | 2: N14, N15 | 2 |

- **Fixtures:** `tests/fixtures/render-verify2/` (7 films and the fence channels).
- **A final run of every new file and the first-phase `render-verify-*` files:** 19 fail. They are my 17 FAULT and
  KNOWN GAP tests and the first phase's two GAP tests (blank film, half-width picture), which wait on the check
  stage. Every coverage test passes.
- **First-phase tests:** titles only, "FAULT"/"GAP" to "FIXED in the fix round (was …)", in
  `render-verify-chunks`, `-hostile`, `-join` and `-sync`.
- **`docs/RTM.md`:** Status changed for `REQ-TECH-12`, `31`–`44` and `52`–`54` only.
