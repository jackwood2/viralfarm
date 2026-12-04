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
| `page.mjs` | `openFilm()`: the engine's fenced `openPage`, the renderer check, `refresh()` for fresh draws |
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
node worker/plan.mjs --film … --audio voice.wav --out film.mp4 --beats beats.json --words words.json [--draft] [--concurrency 2]
node worker/plan.mjs --frames 210 --chunk-frames 60 --fps 30
```

Each command prints one line of JSON, or the error (`[code] message`) on stderr with exit code 1. Every
failure is a `RenderError` with a `code` (`worker/errors.mjs`). A failed render or join leaves no output
file and no record behind.

## What each check proves, and what it does not

**A frame depends only on its time (`REQ-TECH-33`).** Every render draws again, each first by a freshly
loaded page, and compares pixel for pixel with the run: every keyframe-grid frame inside its range (where
any chunking could start a chunk), the frame just after its range (drawn at the end of the run: the next
chunk's first frame), and `TIME_CHECK_FRAMES` sampled frames. A difference fails the render with the frame
and the pixel count. `join` also compares each chunk's last-drawn frame with the next chunk's first frame
(hashes in the records). So: any two renders of a film agree at every frame where a chunk can start, and
neighbouring chunks agree at their seam. Not proven: that frames inside a chunk, which depend on history
only between grid points, match the one-piece film (a film can still carry state that shows only there);
nothing short of drawing every frame twice proves that. The cost: one reload and one frame per keyframe
interval (every 15 frames at 30 fps) plus two per chunk.

**Joining (`REQ-TECH-34`, `36`).** `join` refuses: records that are not version-2 segment records;
segments differing in film, size, rate, keyframe interval, renderer, browser, image or encoder settings;
gaps and overlaps; chunks that do not start on the keyframe grid or are not `plan()`'s sizes (all equal but
the last); a file whose bytes' hash is not the one in its record (changed, damaged, or swapped under
another record); a file that does not decode cleanly (`ffmpeg -xerror`); a frame count that is not the
record's; different H.264 parameter sets; a chunk whose first frame is not the previous chunk's last-drawn
frame. The records themselves are not signed: whoever can write a record can write a matching hash.

**Sync (`REQ-TECH-40`).** Checked before anything is drawn: the word timings are a voice's (in order, no
overlap beyond 50 ms, no end before its start, none past the film's end); each beat's shot's first frame,
on the frame grid, is within `SYNC_TOLERANCE_MS` of its first word; and at every shot the film declares a
cut (the default; a shot can say `'continuous'`), the picture really cuts there: the change into that frame
(mean difference of 54 × 96 block brightnesses) is at least `CUT_MIN_CHANGE` and at least `CUT_RATIO`
times the change into the frames just before and after. What this proves: the shot list is honest at its
cuts, and the narration starts within the tolerance of them. What it does not prove: where a beat's scene
begins inside a continuous camera move (only the film's word for it), that the scene shows what the words
say (`REQ-PROD-55`, the check stage), or that the word timings match the audio file (they are taken as
given). The thresholds were calibrated on three films; a cut between two very similar pictures, or a shot
that starts with violent motion, can be misjudged, in which case the film should mark it `'continuous'`.
Requirements note: `REQ-TECH-40` speaks of "the first frame of that beat's scene". Where a beat begins
without a cut, no measurement of the picture can say where its scene starts; for those beats the check
rests on the film's declared shot time, and the row cannot ask more of the picture than that unless it says
how a scene boundary without a cut is recognised. Reported as a requirements bug, not narrowed silently.

**Audio (`REQ-TECH-35`) and the final file (`REQ-TECH-31`).** The voice and sounds are mixed into one
track, encoded once to AAC over the whole length, and attached at the join. The file has **no edit lists**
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
three.js and the film's folder; other requests, every WebSocket and service workers are refused. Not
covered: WebRTC; the container's lack of any network (`REQ-TECH-43`) is what closes that.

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
| `CUT_MIN_CHANGE`, `CUT_RATIO` | 8, 1.5 | the cut guard's thresholds (`REQ-TECH-40`) |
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
docker build -f worker/Dockerfile -t viralfarm-worker .
docker run --rm --init --shm-size=2g viralfarm-worker node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --out /tmp/seg.mp4
```

What is pinned and how is in the Dockerfile's header. Run the build from the repository root.
