# worker/ — the render pipeline and the worker image

Turns a film written against the engine (`engine/README.md`) and its voiceover into the final MP4
(`REQ-TECH-12`, `REQ-PROD-47`; rows `REQ-TECH-31` to `40`, `44`). Node scripts (`.mjs`), ffmpeg, and the
engine's own page opener (`engine/tools/page.mjs`).

| File | What |
|---|---|
| `render.mjs` | `render()`: one segment, frames `first` .. `first + count - 1`, with its record `<segment>.json` |
| `join.mjs` | `join()`: segments plus audio into the final MP4, with its record `<film>.json` |
| `plan.mjs` | `plan()` (chunks), `filmInfo()`, `renderFilm()` (the whole film, final or draft) |
| `sync.mjs` | `checkSync()`, `syncReport()`: the beats against the word timings |
| `page.mjs` | `openFilm()`: the engine's `openPage` plus the request allow-list and the renderer check |
| `ffmpeg.mjs` | the encode settings, ffprobe, the MP4's box order |
| `config.mjs` | the config constants, from environment variables with defaults |
| `identity.mjs`, `image-id.mjs` | the worker image's identity, recorded with every segment |
| `index.mjs`, `index.d.mts` | everything above, and its types |
| `Dockerfile`, `Dockerfile.dockerignore` | the worker image (`REQ-TECH-44`) |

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
| `MIN_VIDEO_SECONDS`, `MAX_VIDEO_SECONDS` | 1, 180 | **placeholders**: not decided; the platforms' limits need an evidence file |
| `FINAL_FPS` | 30 | |
| `ENCODE_QP`, `ENCODE_THREADS` | 23, 4 | see below |
| `TIME_CHECK_FRAMES` | 2 | frames per segment drawn again by a fresh browser (`REQ-TECH-33`) |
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

The cost: at QP 23 the sample film's fast, grainy stretch is about 30 Mbps, against YouTube's guide of about
8 Mbps for 1080p (a QP of 26 gave about 20 Mbps). The platforms re-encode uploads; whether the size matters
is open.

A draft is drawn at full size and scaled down in the encode: the engine's canvas is fixed at 1080 × 1920,
so `DRAFT_SCALE` saves encoding and file size but not drawing time; `DRAFT_FPS` saves drawing time.

## The image

```
docker build -f worker/Dockerfile -t viralfarm-worker .
docker run --rm --shm-size=2g viralfarm-worker node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --out /tmp/seg.mp4
```

What is pinned and how is in the Dockerfile's header. Run the build from the repository root.
