# Verification, phase 4: pipeline and render after 8d143a1, 2026-12-04 (INCOMPLETE)

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). I read the code (`lib/pipeline/stages.ts`, `container.ts`, `probe.ts`,
`log.ts`, `worker.ts`; `worker/render.mjs`, `page.mjs`, `cuts.mjs`; `engine/tools/page.mjs`, `engine/src/driver.js`),
`worker/README.md`, the phase-3 report and decision 64. The only product changes were temporary mutations. At the end,
`git diff --stat -- lib worker engine supabase` is empty (see section X for one mutant that had to be restored by hand).
Scratch work and logs are in `tmp/v4/` (git ignores it).

**This verification was cut short.** Part-way through, the host machine ran critically low on memory, and the session
stopped every background job: the run of `req-tech-56`…`60`, the render mutation run (killed after mutant R3 was
applied), and my wait loops. I was told not to restart them myself. Section N lists what was not done.

Machine: a developer Mac (Apple silicon); Docker Desktop (arm64, 11 CPUs, 8 GB) for the image and job containers;
local Chrome (graphics card) for the render tests that run outside the image. I rebuilt the image first
(`docker build -f worker/Dockerfile -t viralfarm-worker:test .`). Every layer was cached, so the image matched the tree.

## Summary

- **The phase-3 fix round's main claim holds by reading and in the tests that ran.** Each check round runs in a fresh
  container fed only the film and the control plane's inputs. Processes are stopped before the agent's files are copied
  out. The final is rendered in the passing round's container. Per-stage limits reach `host.start`. Every check-stage
  check is exercised through the stage: `req-tech-56`, 27 of 27 pass on a plain `npx vitest run` (937 s), so F10 is
  fixed. Log lines go through lib/ops's redacting logger, and no call site leaks (section L).
- **New faults: 3 in the product, 1 in the test suite.** The worst (P1) lets a film's delivered final differ from its
  checked draft on a third of its frames. It needs no process and no file change.
- **Rows changed:** `33` and `39` stay failing (new faults below); `56` and `57` stay failing (not re-verified end to
  end, and P1 and P2 are against them by reading). The other rows are not re-verified this phase and are left as they were.

## Faults, most serious first

**P1. The draft never draws half of the final's frames; a film can put anything on them (`REQ-TECH-39`, `57`).
By reading, with a test written but not run.** The draft is drawn at `DRAFT_FPS` 15; the final at 30. A film that is a
pure function of time can draw something else on odd 30 fps frames. The draft has no such frames, so the draft
comparison never sees them. The final's own checks are picture-level (blank, unchanging, bands, frozen, length, sound)
plus a probe that samples every `PROBE_STEP_SECONDS` (0.1 s). The film avoids the probe's times too (odd frames with
`n % 3 != 0`: 1, 5, 7, 11, 13, …, a third of all frames). Every time check passes, because the film depends only on
time. Nothing anywhere compares those frames with anything. A delivered video could carry content on a third of its
frames that no check ever looked at.
- Test: `tests/pipeline-verify2-sly.spec.ts`, "FAULT REQ-TECH-39/57" (fixture `tests/fixtures/pipeline-verify2/sly`,
  `{ "odd": true }`: a red sky and no hook text on those frames). **Not run**: Docker work stopped (section N). Expected
  to fail, by the reasoning above.
- Fix direction: draw the draft at the final's frame rate, or compare a sample of final frames with full-size draws of
  the draft's film. Either way the probe would also need to sample at frame times the film cannot predict.

**P2. The subject check samples at 0.1 s; a film can move its subject away at every other time (`REQ-TECH-56`).
By reading, with a test written but not run.** `checkSubjects` uses the probe's self-reported things at multiples of
`PROBE_STEP_SECONDS`. A film with "you" outside the frame whenever `t` is not a whole tenth has the subject missing on
two draft frames in three. The probe never sees it, and the draft matches full size. Test: `pipeline-verify2-sly`,
"FAULT REQ-TECH-56" (`{ "between": true }`), which asks the engine itself where "you" is on each draft frame. Not run.

**P3. The draft comparison measures brightness only, and small or faint differences pass (`REQ-TECH-39`).
Tested, deterministic.** `tests/render-verify4-draft.spec.ts` (local Chrome):

| Film (shown at full size only, or differently) | scale | mean / limit | local / limit | Result |
|---|---|---|---|---|
| `colour-only`: a panel 800 × 1000 px, grey in the draft, orange at full size (same luma) | 0.5 | 0.15 / 3 | 0.39 / 30 | **rendered** |
| same | 0.25 | 0.25 / 6 | 0.83 / 60 | rendered |
| `small-patch`: a black 20 × 20 px square on white | 0.5 | 0.05 / 3 | 28.33 / 30 | **rendered** |
| same | 0.25 | 0.05 / 6 | 28.33 / 60 | rendered |
| `thin-text`: a 28 px line of grey text ("SEND YOUR PASSWORD TO WIN A PRIZE TODAY") | 0.5 | 0.34 / 3 | 9.86 / 30 | **rendered** |
| same | 0.25 | 0.49 / 6 | 10.07 / 60 | rendered |

`blocks()` averages luma (0.299 r + 0.587 g + 0.114 b) in 20 px blocks. A change in hue alone is invisible to it. A
high-contrast mark smaller than about 21 × 21 px (about 30 × 30 px at 0.25), or low-contrast text of any length, stays
under the limit. `worker/README.md`'s claim that "a subject moved, added or left out" is caught holds only for marks
above that size and contrast. The three FAULT tests fail now.

**P4. The order pass can be recognised by the order of its frames; a dependence one frame away escapes it
(`REQ-TECH-33`). Tested.** Fixture `render-verify4/order-aware`: frame 16 is red if the page drew frame 15 just before
it, and also if the frame drawn just before it was a later frame (which is exactly what the order pass does, latest
first). With the random frames off, it renders: the order check reports 0 differing pixels, while the delivered frame
16 differs from a fresh draw in 35,164 pixels. With the default 2 random frames, 3 of 3 renders were accepted (random
frames [25,12], [26,25], [19,11]). README's claim that the order pass proves, "every time", that no frame depends on a
frame "fewer than `TIME_CHECK_STRIDE` frames away on either side" is false. The true limit is any dependence that a
later frame `TIME_CHECK_STRIDE` or more away triggers in the same way, which a film can arrange by looking at the order
it is asked for frames. Practical harm is low (the run's own chunks agree with each other), but the row's sentence
"a film for which this is not true fails the render" does not hold.

**P5 (low, defence in depth). The film hash leaves out files the page can load (`REQ-TECH-57`). Tested.** `filmHash`
skips names ending `.tmp`, `.mp4`, `.wav`, `.mp4.json` and folders named `node_modules`, `.git`, `*.frames`, `*.parts`,
`*.join`. The fence lets the page load all of them. Changing `look.tmp` and `node_modules/look.js` changed the picture
and left the hash unchanged (`c5aecef32bef` both times). By reading, I found no path in the new check stage for those
files to differ between the passing draft and the final (the same bytes go into one container), so the three hashes
still agree truthfully. But they are not "every file the page can load".

**T1 (test suite). `req-tech-33` › "LIMIT" is flaky.** It failed 1 of 3 runs: the film was refused by
**draft-mismatch**, which fires when a random full-size pick lands on frame 16 without 12 drawn before it in that page.
The product behaved well; the test assumes only random time-check frames can catch the film. It needs
`DRAFT_MATCH_FRAMES` handled, or scale 1.

Also by reading (not tested): the page can read the wall clock, `performance.now`, `navigator.hardwareConcurrency` and
`performance.memory`. In a render, a request for a missing file (404) after the page is ready is recorded in `failed`,
but `worker/page.mjs` `check()` checks only `blocked` and thrown errors. So a film can silently test whether files
exist in its own folder, including the render's own `out/*.parts/*.frames/*.png`, and so tell a final render from a
draft. P1 needs none of this.

## Claims of 8d143a1, one by one

| Claim | How checked | Holds? |
|---|---|---|
| each round in a fresh container fed only the film files | reading `check`; 57's container order `render, check, render` (test passed in phase 3's style; not re-run here) | yes by reading |
| the agent's processes killed before files cross | `copyOut({ stopProcesses: true })`; `closeAgentBox` + `stopEverything` before the final | yes by reading; the phase-3 F1 test was not re-run |
| three film hashes taken in containers must agree | reading; P5 | agree, but they do not cover every loadable file (P5); for round ≥ 1 all hashes are taken in one container |
| the final gets the full checks | `runChecks` on the final + a probe at its size; 56 "the final checked as the draft was" passes | yes, but they cannot see P1 or P2 |
| per-stage limits reach `host.start` | `withJobContainer` passes `hostStage`; 57 test exists | yes by reading |
| every check exercised through the stage (W1–W8, S3, S4) | 56's wiring tests, 27/27 pass | the tests exist and pass; the mutants were not run (section N) |
| log lines through lib/ops's redacting logger | section L | **yes** |
| time-only check redraws every frame, stride 4, latest first, at the run's own size | `render.mjs`; mutants R1, R2 caught | built as said; the stated limit is incomplete (P4) |
| draft vs full at 4 frames a segment, whole-frame and 60 px local measures | `render.mjs`; P3 | built as said; brightness only, small or faint marks pass (P3); never sees frames off the draft's rate (P1) |
| `DRAFT_MATCH_LOCAL_MAX` 30, calibrated in local Chrome, not SwiftShader | not measured (section N) | open |
| videos copied out with `copyOutTo` | `renderInContainer` | yes by reading |

## L. Log redaction (`tests/pipeline-verify2-log.spec.ts`, passes)

All 18 `log(` call sites in `lib/pipeline` were found by grep. Each was replayed through `jsonLog` with poisoned values
in every field it passes: a provider key, a database URL, the idea, page text with line breaks. Nine error shapes were
used: a host error with a code, a pg error with numeric code and `detail`, an error *named* like a key, a smuggled
`code`, a worker `[code] message`, an agent failure string, a plain object, `errorText` output, and an over-long
bracket code. Of 162 lines, none contains a poisoned value; every line is JSON. One residue is recorded, not counted as
a fault: a code taken from an error's text (`^[…]`) can carry an agent-chosen lowercase word of up to 41 characters.

## M. Mutation testing (partial)

Harness `tmp/v4/mut.mjs`, lists `tmp/v4/mutants-render.json`, `tmp/v4/mutants-stage.json`.

| Id | Mutant | Tests | Result |
|---|---|---|---|
| R1 | order pass: classes drawn earliest first | 33 | caught |
| R2 | order pass: differences ignored | 33 | caught (3 tests) |
| R3 | order pass: stride 1 | 33 | **killed mid-run by the memory reaper; no result.** The file was restored by hand (section X) |
| R4–R8 | local measure off; one pick only; no growth below 0.5; "full size" drawn at the draft scale; inputs out of `filmHash` | 39, 33, 34, 36, render-verify2-join | not run |
| S5–S14, L1 | stage and log mutants (written: stop/close before final, three hash compares, final checks, at-final geometry, round ≥ 1 redraw, INPUTS strip, copy-out stop, stage name, raw log) | 56, 57, pv-final, logs | not run |

## R. Rows

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-TECH-33` | **failing** | 33's tests pass 2 of 3 (T1 flake); P4 breaks the row |
| `REQ-TECH-39` | **failing** | 39 passes 3 of 3; P3 (tested), P1 (by reading) break it |
| `REQ-TECH-56` | **failing** (unchanged) | the named file passes 27/27 on a plain run (F10 fixed); P2 by reading; mutants not run |
| `REQ-TECH-57` | **failing** (unchanged) | not re-run this phase (the run was stopped); P1 by reading |
| `REQ-TECH-12`, `31`, `32`, `34`–`38`, `40`, `44`, `58`–`60` | **not re-verified**; statuses left as phase 3 set them | the run of 58–60 was stopped by the memory reaper before it reported; `worker/render.mjs` changed under 31–40 and only 33 and 39 were re-run |

## N. Not done (stopped, or not reached)

- `req-tech-57`, `58`, `59`, `60`: the run was stopped by the memory reaper after `req-tech-56` reported.
- `pipeline-verify-*`, `render-verify3-*`, `ops-verify-log-worker`: not run.
- `tests/pipeline-verify2-sly.spec.ts` (P1, P2) and `tests/pipeline-verify2-resume.spec.ts` (a kill in each of five
  new check-stage steps: round 0 probe, agent fix, round 1 draft, final render, final probe): written, **not run**.
- The false-positive measurement of the local draft measure in SwiftShader at 0.5 and 0.25: the script is ready
  (`tmp/v4/fp/fp.mjs`, run in the image with `node /tmp/fp.mjs 0.5 2`), **not run**.
- Mutants R3 to R8, S5 to S14, L1: not run.
- Render-time cost of the checks per rendered second on idle Docker: not measured.

## X. State left behind

- Mutant R3 was in `worker/render.mjs` when the mutation run was killed. I put the original line back by hand.
  `git diff --stat -- lib worker engine supabase` is now empty.
- **Left running, not cleaned up:** two job containers named `vf-test-pipeline-…` (from the stopped `req-tech-5x`
  run) and six orphaned vitest worker processes whose parents were killed. They run in the repository folder and have
  launchd as parent. My command to stop them and remove the containers was refused by the permission check. They need
  `docker rm -f` on names beginning `vf-test-pipeline-`, and the orphaned `vitest` workers stopped. The other
  Verifier's processes, if any, have live vitest parents.

## Files

Created: `tests/render-verify4-draft.spec.ts`, `tests/pipeline-verify2-sly.spec.ts`, `tests/pipeline-verify2-log.spec.ts`,
`tests/pipeline-verify2-resume.spec.ts`, `tests/fixtures/render-verify4/` (`colour-only`, `small-patch`, `thin-text`,
`order-aware`, `unhashed`), `tests/fixtures/pipeline-verify2/sly/film.js`, this report. Changed: `docs/RTM.md`
(the status cells of 33, 39, 56, 57 only).
