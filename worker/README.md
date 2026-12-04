# worker/ — the render pipeline and the worker image

Turns a film written against the engine (`engine/README.md`) and its voiceover into the final MP4
(`REQ-TECH-12`, `REQ-PROD-47`; rows `REQ-TECH-31` to `40`, `44`). Node scripts (`.mjs`), ffmpeg, and the
engine's own page opener (`engine/tools/page.mjs`).

| File | What |
|---|---|
| `render.mjs` | `render()`: one segment, frames `first` .. `first + count - 1`, with its record `<segment>.json` |
| `join.mjs` | `join()`: segments plus audio into the final MP4, with its record `<film>.json` |
| `plan.mjs` | `plan()` (chunks), `filmInfo()`, `renderFilm()` (the whole film, final or draft) |
| `sync.mjs` | `checkSync()`, `syncReport()`, `validateWords()`: the beats against the word timings |
| `cuts.mjs` | `measureCuts()`: the picture at every shot the film declares a cut |
| `page.mjs` | `openFilm()`: the engine's fenced `openPage`, the renderer check, `fresh()` (a new browser context) for fresh draws |
| `ffmpeg.mjs` | the encode settings, ffprobe, the MP4's box order |
| `config.mjs` | the config constants, from environment variables with defaults |
| `identity.mjs` | the worker image's identity, measured from the files that decide the pixels |
| `index.mjs`, `index.d.mts` | everything above, and its types |
| `Dockerfile`, `Dockerfile.dockerignore`, `apt-packages.txt` | the worker image and its pinned packages (`REQ-TECH-44`) |
| `bench/` | experiments, not the pipeline: `renderers.mjs` (llvmpipe against SwiftShader), `draft.mjs` (time per frame by scale) |

## Calling it

```js
import { render, join, plan, renderFilm } from './worker/index.mjs';

// one segment (REQ-TECH-32): writes seg.mp4 and seg.mp4.json, returns the record
await render({ film: '/engine/films/sample/film.js', first: 0, count: 60, scale: 1, fps: 30, out: 'parts/seg_000000.mp4' });

// join (REQ-TECH-34, 35, 36): refuses mismatched or non-contiguous segments, audio longer than the picture
await join({ segments: ['parts/seg_000000.mp4', 'parts/seg_000060.mp4'], audio: 'voice.wav', out: 'film.mp4' });

// the whole film: sync check first, chunks (several browsers at once), join
const beats = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 8 }, { shot: 'land', word: 15 }];
await renderFilm({ film, audio: 'voice.wav', out: 'draft.mp4', beats, words: 'words.json', draft: true });  // REQ-TECH-39
await renderFilm({ film, audio: 'voice.wav', out: 'film.mp4', beats, words: 'words.json', concurrency: 2 });
plan({ frames: 210, chunkFrames: 60, fps: 30 });   // [{ first: 0, count: 60 }, ..., { first: 180, count: 30 }]
```

```
node worker/render.mjs --film /engine/films/sample/film.js --first 0 --count 60 [--scale 1] [--fps 30] --out seg.mp4 [--keep-frames dir]
node worker/join.mjs --audio voice.wav [--audio sound.wav] --out film.mp4 [--min-seconds 1 --max-seconds 180] seg_*.mp4
node worker/plan.mjs --film … --audio voice.wav --out film.mp4 --beats beats.json --words words.json [--draft] [--scale 1]
  [--fps 30] [--chunk-frames 60] [--concurrency 2] [--min-seconds 15] [--max-seconds 90] [--time-check-random 2]
node worker/plan.mjs --frames 210 --chunk-frames 60 --fps 30
```

Each command prints one line of JSON, or the error (`[code] message`) on stderr with exit code 1. Every
failure is a `RenderError` with a `code` (`worker/errors.mjs`). A failed render or join leaves no output
file and no record behind.

## What each check proves, and what it does not

**A frame depends only on its time (`REQ-TECH-33`).** Every render, after drawing its frames:
1. draws again, each first by a page in a **new browser context** (no storage, no cache, nothing shared with
   the run), and compares pixel for pixel with the run: every keyframe-grid frame inside its range (where any
   chunking could start a chunk), the frame just after its range (drawn at the end of the run: the next chunk's
   first frame), `TIME_CHECK_FRAMES` sampled frames (the last, then evenly back), and `TIME_CHECK_RANDOM`
   frames picked at random between grid points from a seed drawn fresh for this render and recorded, so a film
   cannot know which;
2. **the order pass**: draws every frame of its range once more, **at the range's own size and from the run's
   own address** (a film cannot tell this pass from the run by its scale, its URL or its canvas), split into
   `TIME_CHECK_STRIDE` (4) classes: fresh page r draws the frames first + r, first + r + stride, ... latest
   first. Each frame is compared pixel for pixel with **the run's own frame**, the picture that is delivered.

A film's page also has no storage at all (the engine refuses it), so nothing outlives a page. `join` compares
each chunk's last-drawn frame with the next chunk's first frame, as pictures and as decoded files, and
`renderFilm` hashes the film's folder again after the join and refuses the film if it changed while it was drawn.

What is proven, for every frame of the range, every time: its picture does not depend on any earlier frame
having been drawn (in the order pass no earlier frame comes before it), nor on any frame fewer than
`TIME_CHECK_STRIDE` frames away on either side (none of those comes before it either); and at every grid frame,
at the seam, at the sampled and the random frames, a fresh page agrees with the run exactly.

**What is not proven (the limit).** No set of passes short of drawing every frame in its own fresh page can show
that a frame is the same after *every* possible history. A film whose frame depends on having drawn frames at
`TIME_CHECK_STRIDE` or more frames away **on both sides** (for example: frame 16 changes if frame 12 or frame 20
was drawn before it) looks the same in the run (12 comes first) and in the order pass (20 comes first); only
the fresh draws catch it, which happens when a random frame lands on an affected frame (about
`TIME_CHECK_RANDOM` in the chunk's non-grid frames; 2 in 56 for a 60-frame chunk at 30 fps). The test
`tests/req-tech-33.spec.ts` › "LIMIT" shows it passing. Drawing every frame fresh would close it at the cost of a
page load (the film built again) per frame. Wording suggested for `REQ-TECH-33`: "A frame depends only on its
time. Every frame of a render is drawn a second time with no earlier frame, and no frame within
`TIME_CHECK_STRIDE` frames, drawn before it, at the render's own size, and must be identical to the delivered
frame; grid frames, the frame after each chunk and `TIME_CHECK_RANDOM` random frames are also drawn by a fresh
browser. A film that fails any of these fails the render. A dependence on frames further away on both sides is
caught only by the random frames."

Cost, measured 2026-12-04 in the worker image (SwiftShader, 4 cores), the sample's frames 60 to 89 (1 s at
30 fps, one chunk), in seconds per rendered second (`checkMs` in every record; `worker/bench/draft.mjs`):

| Size | Drawing | Checks before (order pass at 0.125, one draft frame) | Checks now |
|---|---|---|---|
| full, 30 fps | 46 to 48 | 34.0 (+71%) | 66.6 (+144%) |
| draft 0.5, 30 fps | 16.8 | 29.5 (+176%) | 38.9 (+232%) |

Whole chunk, start to finish: full size 87.7 s before, 117.7 s now (+34%); draft 48.2 s before, 57.5 s now
(+19%). The order pass now costs one more drawing of every frame at the render's own size (it was two drawings
at an eighth of the size), and `TIME_CHECK_STRIDE` page loads per chunk; a draft also draws `DRAFT_MATCH_FRAMES`
(4) frames at full size per chunk instead of one. Measured one run each, nothing else running.

**Joining (`REQ-TECH-34`, `36`).** `join` refuses: records that are not version-3 segment records;
segments drawn in another image than the joiner's own (`join` runs where the chunks were drawn);
segments differing in film, film hash (the film's folder and the word timings and beats it was rendered with:
two versions of a film are never joined), size, rate, keyframe interval, renderer, browser, image or encoder
settings; records that do not show every time check their recorded plan requires;
gaps and overlaps; chunks that do not start on the keyframe grid or are not `plan()`'s sizes (all equal but
the last); a file whose bytes' hash is not the one in its record (changed, damaged, or swapped under
another record); a file that does not decode cleanly (`ffmpeg -xerror`); a file whose own first picture, decoded by the
joiner, is not the one its record names (a record moved onto other frames, even with its hash recomputed); a
frame count that is not the record's; different H.264 parameter sets; a chunk whose first frame is not the
previous chunk's last-drawn frame (compared as PNGs and as decoded keyframes). The records are still not
signed: whoever can write the records of *every* chunk consistently can forge them, but then they could as well
have drawn the frames; in the job's container that is the job itself (`REQ-TECH-13`).

**Sync (`REQ-TECH-40`).** Checked before anything is drawn: the word timings are a voice's (in order, no
overlap beyond 50 ms, no end before its start, none past the film's end); each beat's shot's first frame,
on the frame grid, is within `SYNC_TOLERANCE_MS` of its first word; at every shot the film declares a cut
(the default), the picture really cuts there: the change into that frame (mean difference of 54 × 96 block
brightnesses) is at least `CUT_RATIO` times the change into the frames just before and after, and above
`CUT_NOISE_FLOOR` (the grain between identical pictures; no size of cut is required, so an honest cut between
similar pictures passes); and at every shot declared `'continuous'`, no hidden hard cut lies within
`CONTINUOUS_WINDOW` seconds of its start (no frame whose change is `CONTINUOUS_CUT_RATIO` times both
neighbours'), and every marked thing on screen half a second into the shot is on screen at its first frame. What this proves: the shot list is honest at its
cuts, and the narration starts within the tolerance of them. What it does not prove: where a beat's scene
begins inside a continuous camera move (only the film's word for it), that the scene shows what the words
say (`REQ-PROD-55`, the check stage), or that the word timings match the audio file (they are taken as
given). The ratio was calibrated by the Verifier on eight films (honest cuts 2.1 to 126 times their neighbours; no
false cut passes 1.5). A cut into a shot that starts with violent motion can fall under 1.5; a hidden cut in a
continuous shot next to violent motion can stay under 3. `engine/tools/check.mjs` runs the same guard, so a
film's author sees it before the render.
Requirements note: `REQ-TECH-40` speaks of "the first frame of that beat's scene". Where a beat begins
without a cut, no measurement of the picture can say where its scene starts; for those beats the check
rests on the film's declared shot time, and the row cannot ask more of the picture than that unless it says
how a scene boundary without a cut is recognised. Reported as a requirements bug, not narrowed silently.

**Audio (`REQ-TECH-35`) and the final file (`REQ-TECH-31`).** The voice and sounds are mixed into one
track, encoded once to AAC over the whole length, and attached at the join. How the voice's start meets AAC's
1,024 priming samples is one setting, `AUDIO_START` (decision 42, for Yesh and Jack): `trim-priming-silent-start`
(the default, described next), `late-21ms` (no edit lists, nothing advanced: nothing lost, the whole voice
21.3 ms late) or `edit-list` (edit lists trim the priming and the pictures' delay: on time and nothing lost where
edit lists are honoured, but the file then has edit lists). As built, the file has **no edit lists**
(Meta: "no edit lists"; YouTube: "No Edit Lists": `docs/evidence/platform-upload-limits.md`), a closed GOP,
and both streams starting at 0 (the pictures use negative composition offsets; decode times are rewritten
to an even sequence). Without an edit list nothing trims the AAC encoder's 1024 priming samples, so the
audio is advanced by them: every sample of the voice from 21.3 ms on plays exactly on time, and **the
voice's first 21.3 ms are not heard** (the encoder's silent priming plays instead). A voice that starts
speaking at its very first sample loses that much; a voice with any lead-in silence loses nothing.

**Image identity (`REQ-TECH-36`, `44`).** Measured at run time, once per process (about 0.6 s in the image):
a hash of the engine, the worker, the lock file, three.js and Playwright, ffmpeg's -version text and, in the
image, every file of the browser (with SwiftShader), the fonts and fontconfig, Mesa and Vulkan, ffmpeg and
its libraries, the package list, and the architecture (about 1.2 GB). Any change to them gives a new
identity, and segments with different identities are not joined.

**The fence (`REQ-TECH-38`)** is the engine's (`engine/README.md`): the page may load only the engine,
three.js and the film's folder (links resolved); other requests and every WebSocket are refused; workers,
shared and service workers and WebRTC are refused at construction; storage is unavailable; Chromium resolves no
host name and uses no proxy. None of the 28 channels the Verifier tried reaches an outside listener. What
remains, and what the container's lack of any network (`REQ-TECH-43`) closes: any channel to an IP literal that
none of these sees.

**The draft is the final, smaller (`REQ-TECH-39`).** The page is 1080 × 1920 at every scale; only the drawing
buffers shrink. Each draft segment also draws `DRAFT_MATCH_FRAMES` (4) of its frames at full size in one fresh
context: the segment is cut into that many equal parts and one frame is picked at random in each (from the
render's recorded seed; `join` checks the record names those frames). Each is compared with the draft's at the
scale of 54 × 96 blocks, two ways: the mean over the whole frame must not exceed `DRAFT_MATCH_MAX` (a picture
drawn differently all over), and the mean over any 3 × 3 blocks (60 × 60 px at full size) must not exceed
`DRAFT_MATCH_LOCAL_MAX` (a subject moved, added or left out: something small that hardly moves the mean). Both
limits are at a scale of 0.5 and grow as 0.5 / scale below it. Over either, the render fails with
`draft-mismatch`. Measured: the sample at 0.5, mean 0.5 to 1.4 and local up to 9.7; at 0.25, local up to 20; a
film that draws differently by its drawing buffer's size, mean 11.9; a 0.35 m box moved between the draft and
full size, local 113. What is caught every time: a difference over the whole frame or in any 60 × 60 px patch,
on any frame of a part it covers whole (so, with 4 parts, anything lasting half a chunk); a shorter difference
is caught with the share of its part it covers. A difference smaller than about 3 × 3 blocks and faint can pass.

`film` is a module path under the repository root, as the engine page takes it. The film's page may load
only `/engine/`, `/node_modules/three/` and the film's own folder (`REQ-TECH-38`).

A **beat** is `{ shot, word }`: a shot name from the film's `shots` and the index, in the word timings,
of the first word of that beat's narration. `renderFilm` refuses to start without beats and word timings
unless `skipSync: true` is passed.

## Config

| Variable | Default | |
|---|---|---|
| `DRAFT_SCALE`, `DRAFT_FPS` | 0.5, 15 | proposed |
| `SYNC_TOLERANCE_MS` | 100 | until measured |
| `PAGE_READY_TIMEOUT`, `FRAME_TIMEOUT` | 60 000, 180 000 ms | |
| `MIN_VIDEO_SECONDS`, `MAX_VIDEO_SECONDS` | 15, 90 | proposed, the same names and defaults as `lib/agent/timeline.ts`; inside every platform limit in `docs/evidence/platform-upload-limits.md` |
| `FINAL_FPS` | 30 | |
| `ENCODE_QP`, `ENCODE_THREADS` | 23, 4 | see below |
| `TIME_CHECK_FRAMES` | 1 | sampled frames per segment drawn again fresh, on top of the grid frames and the next chunk's first (`REQ-TECH-33`) |
| `TIME_CHECK_RANDOM`, `TIME_CHECK_STRIDE` | 2, 4 | random frames per segment drawn fresh; the order pass's classes (`REQ-TECH-33`). `TIME_CHECK_ORDER_SCALE` and `TIME_CHECK_FULL` are gone: set, they are refused |
| `CUT_RATIO`, `CUT_NOISE_FLOOR`, `CONTINUOUS_CUT_RATIO`, `CONTINUOUS_WINDOW` | 1.5, 1, 3, 1 s | the shot-list guard (`REQ-TECH-40`) |
| `DRAFT_MATCH_MAX`, `DRAFT_MATCH_LOCAL_MAX`, `DRAFT_MATCH_FRAMES` | 3, 30, 4 | the draft-against-full-size limits at scale 0.5, whole-frame mean and 3 × 3-block mean; frames compared per segment (`REQ-TECH-39`) |
| `MIN_FRAME_WIDTH` | 64 | the smallest frame a scale may give; smaller is `bad-input` before a browser starts |
| `AUDIO_START` | `trim-priming-silent-start` | decision 42: also `late-21ms`, `edit-list` |
| `ENGINE_BROWSER` | `chrome` (`swiftshader` in the image) | which browser draws; in `swiftshader` mode the browser's renderer string must say SwiftShader |

## The encode: where it departs from the research note, and why

`docs/research/render-and-join.md` recommends `-crf 18`. Measured on 90 real frames of the sample film
(2026-12-04, ffmpeg 9.0.1): three 30-frame chunks encoded with `-crf` and joined decoded differently from
the same frames encoded in one piece in 75 of 90 frames, because constant-rate-factor rate control carries
state from one group of pictures to the next. With a constant quantiser (`-qp`), all 90 frames were
identical. x264's output also changed with its thread count (1, 4 and automatic gave three different
files), so the thread count is fixed. `-b_strategy 0` fixes the B-frame pattern. Chunks are a whole number
of keyframe intervals (`plan()` refuses otherwise), so keyframes fall in the same places however a film is
split. The join copies every packet unchanged (`-auto_convert 0`; by default ffmpeg's concat rewrites
H.264 packets with in-band parameter sets) and refuses segments whose parameter sets differ.

The join rewrites the joined pictures' decode times to an even sequence two frames behind (the B-frame
delay): a chunk too short to hold B-frames otherwise left a jump that, without an edit list, made the track
longer than its frames. Presentation times are not changed.

The cost: at QP 23 the sample film's fast, grainy stretch is about 30 Mbps, against YouTube's guide of about
8 Mbps for 1080p (a QP of 26 gave about 20 Mbps). The platforms re-encode uploads; whether the size matters
is open.

A draft is drawn at the draft size: the engine's `scale` option draws the canvas, the finishing pass and
the lettering smaller with the same composition (`engine/README.md`). Measured on 2026-12-04, frames 75 to 89
of the sample (its fast move, motion blur 6), time to draw and capture one frame:

| Where | Full (1080 × 1920) | Draft (`DRAFT_SCALE` 0.5) | Quarter |
|---|---|---|---|
| Developer Mac, graphics card (frames 60 to 89) | 0.46 s | 0.20 s | |
| Worker image, SwiftShader, 4 cores | 2.91 s | 1.05 s | 0.64 s |
| Worker image, SwiftShader, 2 cores | 4.14 s | 1.58 s | |

With `DRAFT_FPS` 15 against 30, a draft costs about a fifth of the final's drawing.

## The image

```
docker build -f worker/Dockerfile -t viralfarm-worker .          # the tests use the tag viralfarm-worker:test
docker run --rm --init --shm-size=2g viralfarm-worker node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --out /tmp/seg.mp4
```

What is pinned and how is in the Dockerfile's header. Run the build from the repository root.
