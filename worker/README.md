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
| `page.mjs` | `openFilm()`: the engine's fenced `openPage`, the renderer check (the renderer as the browser process reports it through the DevTools protocol, never the page's `window.engineRenderer`, which film code can assign), `fresh()` (a new browser context) for fresh draws |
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

**A frame depends only on its time (`REQ-TECH-33`).** What the check is for (Yesh, 2026-12-04): catching an
agent's **accidental** mistakes (a film that keeps state between frames, unseeded random numbers, physics or
particles stepped from the last call, a value eased from the last call's), **not** a film written to cheat. Render
time matters more than defeating an adversarial film. So the default, `TIME_CHECK_MODE` `sampled`, draws a few
frames again; `full` (the stride redraw) stays, tested, for when a stronger check is wanted.

Both modes, every render, after drawing its frames (the run draws them in order, in one page):
1. **the keyframe grid**: every keyframe-grid frame inside the range (where any chunking could start a chunk) is
   drawn first by a page in a **new browser context** (no storage, no cache, nothing shared with the run) and
   compared pixel for pixel with the run's frame;
2. **the tail**: the frame just after the range (the next chunk's first frame), drawn by the run after its own
   frames, is drawn first by a fresh page and compared. `join` rests on these two: a chunk's first frame is drawn
   fresh, and must be what the previous chunk drew there.

`sampled` (default): **one more fresh page** draws the tail first (that is check 2), then the range's **last**
frame, `TIME_CHECK_SAMPLES` − 2 (default 4) frames **at random** among the frames between the first and the last
that are not on the grid (from a seed drawn fresh for this render and recorded, so a film cannot know which), and
the range's **first** frame, latest first. Each is drawn without drawing the frames before it, and compared pixel
for pixel with **the run's own frame**, the picture that is delivered. In that page every frame after the tail is
drawn after later frames only, a history the run never gives it.

`full`: the grid and the tail as above, `TIME_CHECK_FRAMES` sampled frames (the last, then evenly back) and
`TIME_CHECK_RANDOM` random frames, each first in its own fresh page; and **the order pass**: every frame of the
range drawn once more, **at the range's own size and from the run's own address**, split into `TIME_CHECK_STRIDE`
(4) classes: fresh page r draws the frames first + r, first + r + stride, ... latest first, each compared pixel
for pixel with the run's own frame.

A film's page also has no storage at all (the engine refuses it), so nothing outlives a page. `join` compares
each chunk's last-drawn frame with the next chunk's first frame, as pictures and as decoded files, and
`renderFilm` hashes the film's folder again after the join and refuses the film if it changed while it was drawn.

**What `sampled` catches, every time.** A film that carries anything from one call to the next in a way that
changes the picture. In the run the tail is drawn after every frame of the range; in the sampled page it is the
first frame drawn. So a position accumulated per call, an unseeded `Math.random`, physics stepped by the time since
the last call, particles spawned per call, a value eased from the last call's: each differs at the tail (or, in the
film's last chunk, at the last frame, which the page then draws first), whatever the seed picks.
`tests/req-tech-33.spec.ts` › "sampled mode catches the ordinary accidents" has one film for each, refused at the
first frame the page draws; and a time-only film passes.

**What `sampled` does not catch.**
- A dependence that shows **only on frames it does not draw**: for example a frame that changes only when some
  particular earlier frame was drawn before it, with nothing showing at the tail or the last frame. It is caught
  only if a random frame lands on an affected frame: with 4 random frames in a 60-frame final chunk (56 candidate
  frames), a dependence that shows on k frames of the chunk is caught with probability 1 − C(56 − k, 4) / C(56, 4)
  (k = 6: 37 %; k = 19, a third of the chunk: 82 %). `tests/req-tech-33.spec.ts` › "LIMIT of sampled mode" shows such
  a film rendering. Drafts and finals are checked separately, each with its own seed.
- A dependence that the tail and the sampled frames happen to reproduce (a state that returns to the same value).
- **A film written to tell the checks from the run** (by the order in which it is asked for frames, by timing, by
  what has been drawn in the page): out of scope by the decision above, in both modes. The Verifier's films that do
  this (`tests/render-verify3-history.spec.ts`, `tests/render-verify4-draft.spec.ts` › order-aware) render.

**What `full` adds.** Every frame is drawn a second time with no earlier frame drawn before it, so any dependence on
earlier frames shows, on every frame; and with no frame fewer than `TIME_CHECK_STRIDE` frames away on either side
drawn before it. That holds for a film that does not recognise the order pass; it is **not** proven "every time"
(the earlier wording of this file was wrong): a film can look at the order it is asked for frames (latest first, in
classes) and behave differently, and a dependence on frames `TIME_CHECK_STRIDE` or more away on both sides is caught
only by the random frames (`tests/req-tech-33.spec.ts` › "LIMIT of full mode"). No set of passes short of drawing
every frame in its own fresh page can show that a frame is the same after *every* possible history.

Cost, measured 2026-12-04 in the worker image (SwiftShader, 4 cores, `--cpus=4`), the sample's frames 60 to 89
(1 s at 30 fps, one chunk; its fast move with motion blur), seconds per rendered second (`checkMs` in every
record; `node worker/bench/draft.mjs 60 30 1 0.5` with `TIME_CHECK_MODE` set). One run each, nothing else running:

| Size | Drawing | Checks, `full` (before) | Checks, `sampled` (now, default) |
|---|---|---|---|
| full, 30 fps | 47.9 / 46.9 | 70.3 (+147 %) | 16.8 (+36 %) |
| draft 0.5, 30 fps | 18.8 / 18.4 | 43.5 (+231 %) | 17.4 (+95 %) |

Whole chunk, start to finish (drawing, checks, encode): full size 123.4 s in `full`, 69.6 s in `sampled` (−44 %);
draft 37.8 s against 64.0 s (−41 %). Frames drawn again per chunk: `full` all 30 plus the fresh ones; `sampled` 8
(the grid frame 75, the tail 90, and 6 samples). A draft's remaining check cost is mostly its `DRAFT_MATCH_FRAMES`
(4) frames drawn at full size. Not measured: a real final's 60-frame chunks (the sampled page's draws stay 7; the grid pages grow to 3, one per
half second) and a real draft's 15 fps chunks.

The checks' share that remains in `sampled` mode: per chunk, one fresh page per grid frame (a page load builds the
film and draws its frame 0, then the frame), one more page for the tail and the samples, and, in a draft,
`DRAFT_MATCH_FRAMES` (4) frames drawn at full size in one page.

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
scale of 54 × 96 blocks, **in colour**: per block, the largest of the red, green and blue differences of the
block averages (`draftDifference`; until 2026-12-04 brightness only, so a change of hue at the same brightness
passed: verification phase 4, P3). Two measures: the mean over the whole frame must not exceed `DRAFT_MATCH_MAX`
(a picture drawn differently all over), and the mean over any 3 × 3 blocks (60 × 60 px at full size) must not
exceed `DRAFT_MATCH_LOCAL_MAX` (a subject moved, added, left out or recoloured: something small that hardly moves
the mean). Both limits are at a scale of 0.5 and grow as 0.5 / scale below it. Over either, the render fails with
`draft-mismatch`. Measured on every 15 fps frame of the sample (105 frames), the largest honest values, colour
(brightness only in brackets):

| Where | Scale | Mean (limit) | Local (limit) |
|---|---|---|---|
| Developer Mac, graphics card | 0.5 | 1.90 [1.49] (3) | 17.1 [14.7] (30) |
| Developer Mac, graphics card | 0.25 | 3.89 [2.95] (6) | 32.5 [24.0] (60) |
| Worker image, SwiftShader, 4 cores, Mac (before the fix below) | 0.5 | 12.8 [11.2] (3) | 160.3 [141.8] (30) |
| Worker image, SwiftShader, 4 cores, Mac (before the fix below) | 0.25 | 13.5 [11.7] (6) | 160.4 [141.9] (60) |
| Worker image, SwiftShader, 4 cores, x86-64 Linux (after) | 0.5 | 1.79 (3) | 22.6 (30) |
| Worker image, SwiftShader, 4 cores, x86-64 Linux (after) | 0.25 | 4.69 (6) | 34.3 (60) |
| x86-64 Linux, system Chrome 158, NVIDIA RTX 2060 (after) | 0.5 | 1.83 (3) | 16.3 (30) |
| x86-64 Linux, system Chrome 158, NVIDIA RTX 2060 (after) | 0.25 | 3.41 (6) | 32.9 (60) |

**Found 2026-12-04, fixed the same day (in the engine, not the check).** Two engine faults made honest drafts of
the sample differ from its full size, and a real draft be refused with `draft-mismatch`:
- **The road vanished in software.** In SwiftShader (the image, and Chrome on a Linux machine before the change in
  `engine/tools/page.mjs`) frames of the last shot were drawn without the road at 0.5 or 0.25 (on the Mac: 15 fps frames 81, 90 to
  92, 98, 100, 102, 104; on x86 also 76, 78, 79, 84, 87, 89, 93 to 97, 99 and others, up to local 160 and mean
  13.5), and full-size frame 90 had lost part of it too. Cause, measured: `E.ground` was two triangles 3 km across;
  cut by the camera's near plane, their depth came out too coarse for the road 2 cm above, in patches that change
  with the buffer's size. Cutting only the ground into 50 m squares brought frames 78 to 104 from local 160 to at
  most 31 at 0.5 and 20 at 0.25; cutting only the road changed nothing (160). The ground is now cut so.
- **Lit windows scattered differently at each size.** The buildings' seed for which windows are lit was an
  interpolated value fed to a sine hash, so it differed by a hair from pixel to pixel and lit pixels scattered over
  a pane: up to local 195 on an NVIDIA card (frame 78), 31 in SwiftShader (frame 80). The seed is now `flat`.

`tests/req-tech-39.spec.ts` › "the sample's last shot" draws every 15 fps frame of the last shot at both sizes in
the machine's browser and in the image and holds each to the limits (before the fix: local 195.2 on the card,
160.2 in the image). On a Linux machine `ENGINE_BROWSER=chrome` now really uses the graphics card
(`engine/README.md`); before, it fell back to SwiftShader there.

Earlier: a film that draws differently by its drawing buffer's size, mean 11.9; a 0.35 m box moved between the
draft and full size, local 113. What is caught every time: a difference over the whole frame or in any 60 × 60 px
patch, in any colour channel, on any frame of a part it covers whole (so, with 4 parts, anything lasting half a
chunk); a shorter difference is caught with the share of its part it covers. **What passes**: a difference smaller
than about 3 × 3 blocks and faint, in every channel: a high-contrast mark under about 21 × 21 px at 0.5 (about
30 × 30 px at 0.25), or thin low-contrast text of any length (`tests/render-verify4-draft.spec.ts`: a black 20 px
square, a 28 px line of grey text). Colour does not change these, since their difference is the same in every
channel; closing them would need a finer grid and calibrated per-pixel limits, which this check does not attempt.

**Frames the draft does not have (`REQ-TECH-39`, `57`).** The draft is drawn at `DRAFT_FPS` (15), the final at 30:
the final's odd frames are never drawn in the draft, so the draft comparison never sees them. Under the decision
above (accidents, not attackers) no heavier check is added. What looks at them: the final's own checks, run on the
final file in the check stage (`lib/pipeline`): the picture checks (blank, unchanging, bands, frozen, length,
sound) read every frame of the final; the page probe of the final poses **every** final frame, odd and even (the
subject and geometry checks), and draws every `PROBE_FINAL_DRAW_EVERY` (3) of the hook beat's frames, which
alternate odd and even (the hook-text check); and the final's own time-only checks above. What is **not** looked
at: anything on an odd final frame that none of those checks measures (a sky drawn in another colour, say). A film
that does that is a pure function of time written to differ where the draft does not look, an attack, which is out
of scope.

`film` is a module path under the repository root, as the engine page takes it. The film's page may load
only `/engine/`, `/node_modules/three/` and the film's own folder (`REQ-TECH-38`), and in that folder **only files
the film hash covers**: `filmHash` leaves out the render's own outputs (names ending `.mp4`, `.wav`, `.tmp`,
`.png.tmp`, `.mp4.json`; folders ending `.frames`, `.parts`, `.join`) and folders named `node_modules` and `.git`,
and the render's page (`worker/page.mjs`) and the check stage's probe refuse every such path (compared without
regard to case), failing with `outside-request` (`REQ-TECH-57`; verification phase 4, P5). So two renders with the
same film hash were drawn from the same loadable files.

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
| `FINAL_MAX_VIDEO_KBPS` | 6000 | the final's video bitrate cap, kilobits per second, with a buffer of the same size (`REQ-TECH-95`, decision 119: 6000 for now, about 8000 on Supabase's paid plan); 0: no cap. Never applied to a draft. See below |
| `TIME_CHECK_MODE` | `sampled` | `sampled` or `full`: how a render shows its frames depend only on their time (`REQ-TECH-33`; above) |
| `TIME_CHECK_SAMPLES` | 6 | `sampled`: frames per segment the sampled page draws: the last, the first and the rest at random (at least 2) |
| `TIME_CHECK_FRAMES` | 1 | `full`: sampled frames per segment drawn again fresh, on top of the grid frames and the next chunk's first |
| `TIME_CHECK_RANDOM`, `TIME_CHECK_STRIDE` | 2, 4 | `full`: random frames per segment drawn fresh; the order pass's classes. `TIME_CHECK_ORDER_SCALE` and `TIME_CHECK_FULL` are gone: set, they are refused |
| `CUT_RATIO`, `CUT_NOISE_FLOOR`, `CONTINUOUS_CUT_RATIO`, `CONTINUOUS_WINDOW` | 1.5, 1, 3, 1 s | the shot-list guard (`REQ-TECH-40`) |
| `DRAFT_MATCH_MAX`, `DRAFT_MATCH_LOCAL_MAX`, `DRAFT_MATCH_FRAMES` | 3, 30, 4 | the draft-against-full-size limits at scale 0.5, whole-frame mean and 3 × 3-block mean; frames compared per segment (`REQ-TECH-39`) |
| `MIN_FRAME_WIDTH` | 64 | the smallest frame a scale may give; smaller is `bad-input` before a browser starts |
| `AUDIO_START` | `trim-priming-silent-start` | decision 42: also `late-21ms`, `edit-list` |
| `ENGINE_BROWSER` | `chrome` (`swiftshader` in the image, `gpu` in the GPU image) | which browser draws; in `swiftshader` mode the browser's renderer string must say SwiftShader; in `gpu` mode (Playwright's Chromium, ANGLE on OpenGL ES/EGL) it must name one of `ENGINE_GPU_RENDERER` and nothing that is software, on every page |
| `ENGINE_GPU_RENDERER` | `NVIDIA` | `gpu` mode: comma-separated substrings, one of which the renderer string must contain |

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

**The final's bitrate cap (`REQ-TECH-95`, decision 119).** A final of the longest length must fit the store's
per-file limit (50 MB on Supabase's Free plan: `docs/evidence/production-choices.md` sections 2 and 4). x264 applies a
maximum rate (`-maxrate`, `-bufsize`) only under rate control (CRF or a bitrate), never under the constant quantiser the
segments use, and CRF in the segments would break what the join relies on (above). So the segments and their join are
unchanged, and a FINAL's joined pictures are then encoded once more, in one piece, at constant quality under the cap
(`cappedEncodeSettings`: `-crf ENCODE_QP -maxrate <cap>k -bufsize <cap>k`, the segments' GOP, B-frames, thread count and
time scale) before the audio is attached by the same mux as before. The record carries `videoCap` (the settings, and the
pictures' bytes before and after) and `bytes`; a draft's `videoCap` is null. The joined pictures before this pass are
what `REQ-TECH-34` compares with the film drawn in one piece; the delivered final is one encode further from the drawn
frames. Under the cap a final of `s` seconds holds at most (cap × s + one buffer) / 8 bytes of pictures (the buffer
starts nearly full), plus 192 kbit/s of audio: 60 s at 6000 is at most 45.75 MB of pictures and 1.44 MB of audio.
Measured (`tests/req-tech-95.spec.ts`, this machine's browser, ffmpeg 6.1.1): a deliberately busy 3-second film (random
tiles every frame, a fast sweep) is 2.61 MB capped against 10.50 MB without the cap. The sample film (7 s, the same
segments joined both ways): 5.12 MB capped (about 5.9 Mbit/s overall) against 15.36 MB without (about 17.6 Mbit/s); its
draft against the final (lib/render `draftAgainstFinal`, limits 3 and 30 at scale 0.5) reports nothing either way, the
worst frame measuring mean 2.18 and local 15.56 capped against 1.70 and 15.33 uncapped. The lib/render tool refuses a
final over `VIDEO_MAX_BYTES` as a backstop.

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

**The GPU image** (`RENDER_MODE=sandbox-gpu`): `worker/Dockerfile.gpu` is this Dockerfile with `ENGINE_BROWSER=gpu`
and its own marker line, nothing installed besides (the base image already has GLVND's libEGL and the Vulkan loader;
the driver's libraries come from the host's NVIDIA container toolkit at start). Run it with the card
(lib/host's `gpu` option, `--gpus all,capabilities=graphics`):

```
docker build -f worker/Dockerfile.gpu -t viralfarm-worker:gpu-test .
```

Without the card the browser falls back to Mesa's llvmpipe with no error; `gpu` mode refuses that renderer. The
identity also hashes the NVIDIA driver's graphics libraries when present, so segments drawn with different drivers
are not joined. Measurements: `docs/research/render-gpu-container-2026-12-04.md`.
