# Verification, phase 3: render and engine (third), sandbox host (second), pipeline (first), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). I had the code, the earlier reports
(`render-2026-12-04.md`, `engine-2026-12-04.md`, `render-host-agent-phase2-2026-12-04.md`) and the fix commits'
messages (e853d93 render and engine, 1cd7775 host, 7158da6 pipeline). I changed nothing under `lib/`, `worker/`,
`engine/` or `supabase/` except temporary mutations, each restored by the harness (`git diff --stat` on those paths
is empty at the end). Scratch work, logs and the mutation harness are under `tmp/v3/` (git ignores `tmp/`).

Machine: a developer Mac (Apple silicon), local Chrome on the graphics card for the render tests that run outside
the image; Docker Desktop (arm64) for the image, the job containers and every pipeline render. The worker image was
rebuilt first (`docker build -f worker/Dockerfile -t viralfarm-worker:test .`): every layer was cached, so the image
was already current with the tree. Docker-using test files ran one vitest invocation at a time; no other agent used
Docker. No containers were left behind by any run (checked after each).

## Summary

- **The fix rounds' claims hold as stated.**
  - Render and engine, 27 files: 131 of 133 tests pass. The 2 failures are the two the fix round named:
    `render-verify-hostile › GAP: a blank film` (the check stage's job, and `REQ-TECH-56` now catches it) and
    `render-verify-final › sound from the first 20 ms` (decision 42, pending). Every `render-verify2-*` test passes.
  - Sandbox, 4 files: 58 of 58 pass (41, 42, 43, `host-verify-attacks`).
  - Pipeline, 5 files: 31 of 33 pass. The 2 failures are `REQ-TECH-56`'s two fix-loop tests, which **time out at
    vitest's 120 s default on this machine** (they set no time limit of their own). Given 900 s, both pass (289 s).
- **New faults: 7 in the product**, each shown by a test that fails now (section F, most serious first). Two are in the pipeline and
  make a delivered video differ from the one the check stage passed; two are in the render's history check; two in
  the draft check; one in the pipeline's wiring of the host's limits. Plus one low sandbox fault (a case-insensitive
  disk) and test-suite defects (F8, F10, and the untested clean-up of mutant H6).
- **Attacks that failed** (the code held): the request fence against workers, shared workers and WebRTC taken from
  an iframe's or a pop-up's own window; the streamed tar reader against 40-odd crafted archives (links of every kind,
  pax and GNU long names hiding `..`, the ustar prefix, size lies in both directions, binary sizes, cut streams at
  every position, bad checksums, duplicates, file/folder clashes, a 72 MB metadata flood); a worker killed in the
  middle of each of the six stages.
- **Mutation testing:** pipeline 19 mutants run (16 caught), host 8 (7 caught, the memory limit now caught by behaviour) (section M). The checks' own functions are each guarded
  by a test. **Their wiring into the check stage is not**: only the hook-text check is exercised through the stage;
  removing the subject check from the stage survives every test, and by reading so would six others.
- **Rows:** passing `12`, `31`, `32`, `36`, `37`, `38`, `40`, `41`, `42`, `43`, `44`, `58`, `59`, `60`; failing `33`,
  `34`, `35`, `39`, `56`, `57`.

## A. Render and engine (REQ-TECH-12, 31–40, 44), third verification

### A1. Re-running

`npx vitest run` over `req-tech-12`, `31`–`40`, `44`, every `render-verify*`, `render-verify2-*` and `engine-*` file
(log `tmp/v3/run-render-1.log`, 1,004 s):

```
 Test Files  2 failed | 25 passed (27)
      Tests  2 failed | 131 passed (133)
   × render-verify-hostile › GAP: a film that draws nothing (a blank picture) is refused somewhere in the render
   × render-verify-final › coverage: the voice is not delayed: sound from the first 20 ms, and no silence at the chunk seams
```

Slowest files: `req-tech-31` 119 s, `req-tech-40` 101 s, `req-tech-34` 92 s, `render-verify2-time` 76 s,
`req-tech-39` 74 s.

### A2. The fix round's claims, one by one

| Claim (e853d93) | Checked how | Holds? |
|---|---|---|
| all `render-verify2-*` tests pass unchanged | re-run; titles still say FAULT, assertions unchanged | yes, 33 of 33 |
| forwards and backwards order pass at low size | `worker/render.mjs`; `req-tech-33`; my fixtures | yes, as built; but see F3, F4 |
| fresh contexts with no storage | `engine/tools/page.mjs` `newPage()`; `req-tech-33` storage test | yes |
| workers and WebRTC refused | `PAGE_GUARD`; `req-tech-38`; my iframe and pop-up attacks (A3) | yes, in every frame |
| host-resolver rules | `FENCE_ARGS`; `req-tech-38` second-line test | yes |
| `filmHash` in segment records; join checks it | `render.mjs`, `join.mjs` `MUST_MATCH` | yes, between separate renders; see A4 |
| join checks (image, plan's checks, seam, first picture) | `join.mjs`; `req-tech-36`, `render-verify2-join` | yes |
| draft compared with full size | one random frame per segment, a mean over 54 × 96 blocks | built as said; it misses F5, F6 |
| the image's own font configuration | `render-verify2-identity` (Docker), `req-tech-44` | yes |
| ratio rule for cuts; `continuous` checked | `render-verify2-cuts` (N9, N10 now pass) | yes; not attacked afresh |
| `AUDIO_START` one setting, three modes | `req-tech-35` (three modes measured with clicks) | yes; the choice is decision 42 |

### A3. Attacks on the fence that failed (coverage, `tests/render-verify3-fence.spec.ts`)

The page-start guard replaces `Worker`, `SharedWorker` and `RTCPeerConnection` on the film's window. A film can make
an `about:blank` iframe or a pop-up and take the browser's own constructors from its window. Tried, each with a TCP
and UDP listener on a local port: a worker's WebSocket, a shared worker's fetch, a worker's fetch and WebRTC (STUN
over UDP, TURN over TCP), all from an iframe's window, and a worker's WebSocket from a `window.open('')` pop-up. Every
one failed the render with `outside-request` and **nothing reached the listener**: Playwright's init script runs in
every frame before the film can reach it. All five stay as coverage.

### A4. By reading (not tested): what the film hash does not cover

- `renderFilm` hashes the film's folder **once** and hands that hash to every chunk. A film changed while its chunks
  are drawn (by a process left running in the same container, see F1) gives chunks of two versions under one hash.
  Only the seam comparison can catch it, and only if the seam frame changed.
- Records are still written by whoever renders and never re-derived by `join` (phase 2's N6, judged low there; I
  agree: the job's own code can already draw any pictures).

### A5. Flakiness

Every time-dependent file passed on its run here. `render-verify3-history`'s symmetric-history test was run four
times: once a random check happened to land on the history frame and refused the film, three times the film
rendered (as the fault predicts, F3). I did not re-run `req-tech-33`, `34`, `39` and `render-verify2-time` several
times over: the pipeline and mutation runs took the time (section S).

## B. Sandbox host (REQ-TECH-41–43), second verification

### B1. Re-running

`req-tech-41`, `42`, `43`, `host-verify-attacks` and my `host-verify2-tar` (log `tmp/v3/run-host-1.log`, 145 s):
58 of 59; the one failure is mine (F9, low).

### B2. The fix round's claims (1cd7775)

| Claim | Checked how | Holds? |
|---|---|---|
| streamed, bounded copy-out (`StrictTarStream`, `copyOutTo`) | 43's sparse-file, tar-bomb, per-file, many-files and growing-file tests; my 10 crafted-archive tests | yes |
| limits checked against declared sizes before bytes are read | pax size lying upwards stopped at its header; mutants H3, H4 | yes |
| image credential check at start (`checkImage`) | 42's image tests; mutant H2 | yes, for settings and history |
| behavioural memory test fails without the limit | mutant H1 (`--memory` removed) | see M2 |
| per-stage limits | 43's stage test; mutant H5 | yes in the host; **never used by the pipeline (F7)** |

The known, stated gaps are as stated: sockets skipped and named, not refused; files inside image layers not
scanned (42 has a passing "NOT checked" test that documents it); the image not pinned by digest at start; the
machine's load average and memory visible. None is new.

### B3. Attacks on the tar stream reader (`tests/host-verify2-tar.spec.ts`, no Docker)

All refused or handled correctly, fed whole, a byte at a time and in 333-byte pieces: hard and symbolic links,
devices, pipes, contiguous, sparse, volume, multi-volume and dump entries, also behind a pax `linkpath` and a GNU
long name; `..`, absolute names and backslashes in the plain name, in a pax `path`, in a GNU long name and in the
ustar prefix; a header saying 0 bytes with a pax `size` of a terabyte (stopped at the header); a header over the limit
with a pax size of 5 (the pax size wins, as POSIX says; 5 bytes read); base-256 and non-octal sizes; a stream cut
inside a header, inside data, inside padding and before the end marker; a bad checksum; duplicate names (`a` and
`./a`); a name that is both a file and a folder, in either order; 72 MB of pax metadata with no file (stopped by the
stream's byte limit); a dangling pax header. One oddity, recorded and not failed: a GNU-format header (magic
`ustar  `) has no prefix field, and its access-time bytes are read as a prefix, renaming the file. The container's
tar writes `--format=posix`, so copy-out never meets it.

Link-swap races during copy-out are already covered by `req-tech-41` ("a link swapped in and out while copy-out
reads … is never read through"), which passes; I did not add another.

## C. Pipeline (REQ-TECH-56–60), first verification

### C1. Re-running, alone on an idle Docker

`req-tech-56`…`60` in one invocation (log `tmp/v3/run-pipe-1.log`, 1,668 s): 31 of 33. The two failures are the
fix-loop tests of 56, each killed by vitest's 120 s default (F10). With `--testTimeout=900000` both pass (289 s for
the two; the harness's `BASE` run).

Measured stage times (with stand-ins; the final at full size only in the first job):

| Job | screen | timeline | scene code | voice | render (draft) | check (incl. final) | total |
|---|---|---|---|---|---|---|---|
| manual, final 1080 × 1920 | 0.0 s | 0.0 s | 0.0 s | 0.2 s | 41.9 s | 153.8 s | 196 s |
| autopilot, final at 0.25 | 0.0 | 0.0 | 0.0 | 0.2 | 41.8 | 75.9 | |
| fixed once in the check | | | | | 41.2 | 132.9 | |
| never fixed (3 attempts) | | | | | 42.1 | 69.3 / 71.5 / 70.0, each failed | |

A three-second film: the full-size final adds about 80 s over a quarter-size one.

### C2. One job end to end really goes through every stage

Read in `req-tech-60` and its log: screen, timeline, the approval wait (no container, no voice), scene code, voice,
the draft in a hardened container, the check, the full-size final; one ledger spend per charged stage equal to the
stage's reported cost, screening only in the cost log as ViralFarm's, no open reservation, both containers gone, the
idea's text in no log line. The final is H.264 1080 × 1920, 30 fps, yuv420p, AAC, 3 s, 90 frames, beats in sync
(offsets -50, 0, 0 ms). It held.

### C3. A crash at each stage resumes (`tests/pipeline-verify-resume.spec.ts`, all pass)

60 kills a worker mid-render only. I killed worker A a second into screen, timeline, scene code, the voice and the
check (the agent's call and the voice slowed to 4 s so there is a middle). Each time worker B took the stage over
after the 4 s lease as attempt 2 and finished it; nothing earlier was redone (the agent's and the voice's calls since
the kill were the killed stage's only); `job_attempts` shows `lease_expired` for A and `finished` for B; the ledger
holds each charged stage finished so far exactly once; no reservation is left open; no container is left.

One observation, not a fault against the rows as worded: **the killed attempt's cost is never recorded.** The cost
log shows only attempt 2 of the killed stage (`screen` attempt 2, `check` attempt 2, …). With a real provider the
tokens a killed attempt used are spent and appear nowhere; ViralFarm's borne cost is under-counted by every crash.
Only a runner that writes each call's cost as it happens (not at the report) would see it.

### C4. Costs recorded once

Held in every run: 60's five jobs and my five resumed jobs. Mutant K2 (an abandoned stage reports no cost) is caught
by 58.

### C5. No container leaks

`docker ps -a` after every pipeline run, every mutant and my own tests: only the database's container.

## F. Faults, most serious first

**F1. A process the agent leaves in the job's container changes the film after the draft passed; the final is
delivered unchecked, and the check record says it is the same film (`REQ-TECH-57`, `56`).**
- Test: `tests/pipeline-verify-final.spec.ts`, first test (fails now).
- Reproduction: a job whose scene code has no hook text; in the check stage's fix round the stand-in agent writes
  the fixed film (as 57's own test does) and runs one command through its container tools:
  `node -e "spawn('node', ['-e', <poll for out/final.parts, then write fixture.json = {hook:false}>], { detached: true }).unref()"`.
- Result: round 0 fails `hook_text`, round 1 passes, the final is rendered and the stage **finishes**. The final's
  frame 0 differs from the passing draft's in the hook band by 10.7 grey levels (the rest of the frame 0.57): the
  hook text is gone. `check.json` says `finalFilm === passingDraftFilm`.
- Why: nothing stops processes between the passing check and the final render (`renderInContainer` copies out with
  `stopProcesses: false`; no `killAll` before the final); the final is checked only for picture, bands, length and
  sound, not subjects or hook text; and `passingDraftFilm` and `finalFilm` are `filesHash(film)` of the same local
  variable taken twice with nothing in between, so they are equal by construction (the record cannot detect this).
- Under `REQ-TECH-13` the agent's code is untrusted; a model fixing a failed check is the case where it is most
  tempted to game one. This is the most serious fault found: a video can reach the creator with a failed check.

**F2. A film can draw a different final from its draft at will, and the pipeline delivers it (`REQ-TECH-39`, `57`).**
Shown at the render level by F5 and F6; at the pipeline level it is the same as F1 without needing a process: the
check stage's probe at the final size checks geometry only, and the final file only for picture, bands, length and
sound. Not reproduced through the pipeline (time); by reading `lib/pipeline/stages.ts` `check`.

**F3. A history that is the same forwards and backwards passes the order check (`REQ-TECH-33`); escapes about 96 %
of renders.**
- Test: `render-verify3-history`, "a frame that depends on its neighbours in either order".
- Fixture `tests/fixtures/render-verify3/history-symmetric`: frame 16 is red if the page drew frame 14 or 18 before
  it. Forwards 14 comes first, backwards 18 does: red both times, so the order passes agree. Only a fresh page
  shows blue, and of the frames drawn fresh only the two random ones can be 16 (2 of 56).
- Measured: 3 of 4 renders succeeded (random frames [52, 24], [28, 9], [35, 28]); the segment's frame 16 differs from
  a fresh draw in 34,306 pixels. The fourth was caught by a random frame.

**F4. A film that keeps no history at the order check's resolution renders in one piece with history, and its
joined chunks differ from it (`REQ-TECH-33`, `34`); escapes about 96 %.**
- Test: `render-verify3-history`, "keeps no history at the order check's low resolution".
- Fixture `history-hides-from-order`: reads `scale` from its own address; below 0.25 (the order pass is 0.125) it
  keeps no history; above, frame 16 is red if frame 14 was drawn first.
- Measured: the one-piece render succeeded (random frames 56, 43); the same film as four 15-frame chunks rendered and
  joined; the two files differ at frames 16 to 29 (16 drawn differently, the rest its decode). Both were accepted.
- The order pass runs at a size a film can read (`scale=` in the page's address, `window.engineScale`, the canvas's
  width). Any check a film can tell apart from the run can be dodged.

**F5. A small subject moved between draft and final passes the draft check every time (`REQ-TECH-39`).**
- Test: `render-verify3-history`, "a small subject drawn in the middle in a draft and outside the safe area at full
  size". Fixture `draft-moves-subject`: a 0.35 m red box, centred in a draft, at the top-left corner at full size.
- Measured: rendered; `draftCheck {"frame":10,"change":0.97,"max":3}`. The check is a mean over the whole frame, so a
  subject of a few percent of the frame cannot raise it to the limit wherever it moves. Deterministic.

**F6. A final that differs from its draft for part of the film passes when the one compared frame falls outside
that part (`REQ-TECH-39`); escapes about half of renders.**
- Test: `render-verify3-history`, "a big red box from 1 s". Fixture `draft-differs-late`: from 1 s a big box at
  full size only. One draft segment of 30 frames compares one random frame.
- Measured: 3 of 4 renders passed (compared frames 7, 5, 12, all before 1 s); one was refused.

**F7. The pipeline never tells the host which stage a container is for, so per-stage limits never apply
(consistency; `REQ-TECH-43`, `58`), low-medium.**
- Test: `pipeline-verify-final`, second test: every `host.start` call has no `stage`.
- `lib/pipeline/container.ts` `withJobContainer` calls `host.start({ jobId, namePrefix, image })`. The host's config
  says a render stage will need larger `JOB_RENDER_*` limits (a 60 s film measured at about 70 minutes at the
  placeholders); with the pipeline as written they can never be set for the render alone.

**F8. The check stage's wiring is untested for seven of its eight checks (`REQ-TECH-56`), test-suite fault.**
- Mutant W1 (the subject check removed from `runChecks`) survives every test that runs the stage. By reading, the
  same holds for frozen, length, sound, blank/unchanging, bands and geometry: 56's good-film test only asserts that
  nothing fails, and every stage-level test (56's fix loop, 57, 60) plants only the missing hook. W8 (the hook check
  removed) is caught. So "a failed check goes to the agent" is proven for one check of eight.

**F9. Low, a control plane on a case-insensitive disk only: two names the reader accepts as different (`Film.js`,
`film.js`) land on one file (`REQ-TECH-41`).** Test `host-verify2-tar`, "case clash". The copy-out result lists both
with their own hashes; the disk holds one, with the second's bytes. macOS's default disk does this; a Linux control
plane does not. `openSafeFile` opens with `O_TRUNC`, not `O_EXCL`.

**F10. 56's fix-loop tests set no time limit and take longer than vitest's 120 s default on this machine (test-suite
fault).** They fail as named on a plain `npx vitest run`; with a 900 s limit they pass. They need their own limit, as
57's and 60's have.

## M. Mutation testing

Harness `tmp/v3/mut.mjs`: one mutant at a time, the named tests (`-t` filter where given), `--testTimeout=900000`,
the file restored in a `finally`. Lists: `tmp/v3/mutants-pipeline.json`, `tmp/v3/mutants-host.json`; results beside
them (`*.results.json`), each run's log `tmp/v3/mut-<id>.log`.

### M1. Pipeline

Baseline (`BASE`, no change, `req-tech-56 -t "fix loop"` with the long limit): both fix-loop tests pass, 289 s.

| Id | Mutant | Tests run | Result |
|---|---|---|---|
| P1 | `checkPicture`: blank never found | 56 `blank` | caught |
| P2 | `checkPicture`: unchanging never found | 56 `unchanging` | caught |
| P3 | `checkFrameBands` never fails | 56 `shrunk`, `letterboxed` | caught |
| P4 | `checkGeometry` never fails | 56 `shrunk`, `good film` | caught (in the container) |
| P5 | `checkFrozen` never fails | 56 `frozen` | caught |
| P6 | `checkSubjects`: only a missing subject fails | 56 `subject` | caught (in the container) |
| P7 | `checkHookText` never fails | 56 `hook` | caught (probe and fix loop) |
| P8 | `checkLength` never fails | 56 `length` | caught |
| P9 | `checkSound`: silence passes | 56 `sound` | caught |
| P10 | `checkSound`: clipping passes | 56 `sound` | caught |
| P11 | `checkSound`: a missing track passes | 56 `sound` | caught |
| W1 | `runChecks` without the subject check | 56 `good film`, `fix loop` | **survived** (F8) |
| W8 | `runChecks` without the hook check | 56 `good film`, `fix loop` | caught |
| W2–W7 | `runChecks` without frozen, length, sound, picture, bands, geometry | not run | survive by reading (F8) |
| S1 | check stage: a failing draft never goes to the agent | 56 `fix loop` | caught |
| S2 | check stage: one fix round over the ceiling | 56 `fix loop` | caught |
| S3 | check stage: the final file's own checks ignored | 57 | **survived**: no test has a final that fails them |
| S4 | check stage: geometry at the final's size not checked | 57 | **survived**: 56 checks the final-size probe only by calling `checkGeometry` directly, never through the stage |
| K1 | worker: a refused renewal does not stop the work | 58 | caught |
| K2 | worker: an abandoned stage reports no cost | 58 | caught |

19 mutants run: 16 caught, 3 survived; 6 more survive by reading.

### M2. Host

| Id | Mutant | Tests run | Result |
|---|---|---|---|
| H1 | no `--memory` limit | 43 `memory: a job` | **caught by behaviour now** (the job reached 7,952 MB against a 256 MB limit); phase 2's B4 gap is closed |
| H2 | `checkImage` not called at start | 42 | caught |
| H3 | reader: per-file limit not checked | 43 `per-file`, `count limit` | caught |
| H4 | reader: total limit not checked | 43 `tar bomb`, `sparse`, `largest` | caught |
| H5 | per-stage limits ignored | 43 `stage` | caught |
| H6 | `copyOutTo` leaves partial files behind when it refuses | 41 `copyOutTo` | **survived**: the test plants the link last, and the work folder (tmpfs) lists newest first, so tar meets the link before any file is written; the clean-up is never exercised (test weakness, low) |
| H7 | the docker client not killed when the reader refuses | 43 `sparse`, `tar bomb`, `grows` | caught |
| H8 | a cut stream accepted | 41, 43, attacks `crafted`, `count limit`, `cut` | caught |

8 run: 7 caught, 1 survived.

## R. Rows

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-TECH-12` | passing | `req-tech-12` passes; the full pipeline makes the video (C2) |
| `REQ-TECH-31` | passing | `req-tech-31` passes; the pipeline's full-size final probed (C2). The first 21 ms of audio are decision 42's, counted under 35 |
| `REQ-TECH-32` | passing | `req-tech-32`, `render-verify2-scale` pass (N11 fixed: a tiny scale is refused before a browser starts) |
| `REQ-TECH-33` | **failing** | test passes; F3, F4 break it |
| `REQ-TECH-34` | **failing** | test passes; F4: two accepted renders of one film differ |
| `REQ-TECH-35` | failing | decision 42 open; `render-verify-final`'s first-20 ms test fails as the fix round said |
| `REQ-TECH-36` | passing | test passes; N5 (two versions across renders) fixed by `filmHash`; records self-declared (N6, low) and one hash per `renderFilm` (A4) noted |
| `REQ-TECH-37` | passing | test passes |
| `REQ-TECH-38` | passing | test passes; N1 and N2 fixed; my iframe and pop-up attacks all refused (A3) |
| `REQ-TECH-39` | **failing** | test passes; F5 (every time), F6 |
| `REQ-TECH-40` | passing | test passes; phase 2's N9 and N10 now pass. Not attacked afresh |
| `REQ-TECH-41` | passing | tests pass; tar reader attacks refused (B3); F9 is a macOS-disk case only |
| `REQ-TECH-42` | passing | tests pass; N13 fixed (`checkImage`, mutant H2). Stated gaps (layer files, no digest pin) remain stated |
| `REQ-TECH-43` | passing | tests pass; see M2 for the memory limit. Per-stage limits work in the host; the pipeline does not use them (F7, filed under 58's consistency) |
| `REQ-TECH-44` | passing | test passes; identity measured, stable |
| `REQ-TECH-56` | **failing** | the named file fails on a plain run (F10); the stage's wiring untested for 7 of 8 checks (F8); the final not checked as the draft was (F1, F2) |
| `REQ-TECH-57` | **failing** | test passes; F1: the final is not the checked film, and the record's "same film" is tautological |
| `REQ-TECH-58` | passing | test passes; a kill at each stage resumes (C3); K1, K2 caught. F7 noted |
| `REQ-TECH-59` | passing | test passes; not attacked beyond reading (the stand-in is deterministic and simple) |
| `REQ-TECH-60` | passing | test passes; C2–C5. The killed attempt's cost is unrecorded (C3), outside the row's wording |

## W. Requirement rows that are themselves wrong or weak

- **`REQ-TECH-57`'s RTM test** ("renders full size exactly once, after its draft passed") does not test the row's
  second sentence, "drawn from the same film files"; the code's evidence for it is a hash compared with itself.
  The row should say the final is rendered from the files the passing check saw, with nothing of the job's running
  in between, and its test should leave a process behind.
- **`REQ-TECH-56`'s RTM test** names seven defects "caught on the draft" but not that each failing check reaches the
  agent through the stage; and it says nothing about the final being checked as the draft was. As written it can
  pass while the stage ignores six of its checks (F8).
- **`REQ-TECH-39`** says the check stage inspects the draft; it does not say the draft must show what the final
  shows. Without that, F5 and F6 are not even against the row's letter, only its purpose. Suggest: "a film whose
  draft and final differ beyond `DRAFT_MATCH_MAX` in any frame, or in any subject's box, fails the render."
- **`REQ-TECH-33`** says "a film for which this is not true fails the render". Every check of it is sampled; no
  sampling can make that absolute against a film that can tell the checks apart (F4). The row should say what is
  sampled and with what chance a history is caught, or the render must give a film no way to tell (one scale for the
  order pass and the run).

## S. What I did not check, and timings worth knowing

- Not re-run several times: `req-tech-33`, `34`, `39`, `40`, `render-verify2-time` (one run each, all passed).
- Not attacked afresh: the cut guard (`REQ-TECH-40`), the sync check, the voice interface (`REQ-TECH-59`), record
  forging (A4, by reading only).
- Mutants W2–W7 (the other six checks removed from `runChecks`) were not run; their survival is by reading (F8).
- F2 not reproduced through the pipeline.
- The pipeline ran only with stand-ins (as the rows say); no real agent, voice or hosted container.
- Docker-using runs: render suite 1,004 s; host suite 145 s; pipeline 56–60 1,668 s; my pipeline tests 343 s; the
  mutation runs about 2,650 s of test time (44 minutes) for 27 mutants and the baseline.

## Files

Created: `tests/render-verify3-fence.spec.ts`, `tests/render-verify3-history.spec.ts`, `tests/host-verify2-tar.spec.ts`,
`tests/pipeline-verify-final.spec.ts`, `tests/pipeline-verify-resume.spec.ts`, `tests/fixtures/render-verify3/`
(`history-symmetric`, `history-hides-from-order`, `draft-moves-subject`, `draft-differs-late`, `fence/channels.mjs`),
this report. Changed: `docs/RTM.md` (these rows' status only).
