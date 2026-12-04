# Render benchmark: graphics card against processor-only (2026-12-03/04)

Our own measurement, not a third-party claim. Run on one developer machine (Apple M3 Pro, 11
cores: 5 fast, 6 slower), so it gives ratios and behaviour, **not cloud prices**. The scripts are
in `tools/render-bench/` (`chunk.mjs`: one Chrome drawing a range of frames; `run.mjs`: N Chromes
at once, each on its own share).

**What was rendered:** the heaviest second of a 50-second three.js film in the launch style
(a fast camera move with motion blur, which the engine makes by drawing each frame several times
and blending), 1080 × 1920, 30 frames a second. The same frames in every run.

## Speed

| Where | Renderer | Wall time per frame |
|---|---|---|
| macOS, Chrome, graphics card (Metal), 1 Chrome | hardware | 0.7 s (85 frames a minute; 122 over a longer, lighter stretch) |
| Linux container, 2 cores, 1 Chrome | Chrome's software renderer (SwiftShader) | 12.2 s |
| Linux container, 2 cores, 2 / 4 Chromes | SwiftShader | 12.8 s / 15.9 s |
| Linux container, 4 cores, 1 Chrome | SwiftShader | 7.4 s |
| Linux container, 4 cores, 2 / 4 Chromes | SwiftShader | 5.7 s / 6.0 s |
| Linux container, 2 or 4 cores, 8 Chromes | SwiftShader | crashed (probably the 7 GB memory limit; not confirmed) |

Container: `mcr.microsoft.com/playwright:v1.63.0-noble` under Docker Desktop (arm64), `--cpus`
set to 2 or 4, `--memory=7g`, `--shm-size=2g`, Chromium flags `--use-angle=swiftshader
--enable-unsafe-swiftshader --ignore-gpu-blocklist --no-sandbox`.

What it shows:

- **Each frame has two costs.** Preparing the scene (JavaScript, on the processor) took about
  0.7 s per heavy frame with or without a graphics card. Drawing the pixels took well under 0.1 s
  on the graphics card and about 10 s in software on 2 cores.
- **One Chrome already uses every core it is given** in software (1.9 of 2; 3.0 of 4). Extra
  Chromes add nothing on 2 cores and little on 4. About one Chrome per two cores is best.
- **Doubling the cores about doubles the speed**: roughly 23 core-seconds per heavy frame either
  way. The work spreads across cores and machines.
- **Memory per Chrome limits the container size**: 8 Chromes did not fit in 7 GB.
- If every frame were this heavy, a 50-second film would be about 10 core-hours in software; the
  average frame is perhaps half that. Not priced against a cloud machine.

## Pixels

- The same frame drawn in separate Chromes, or in separate containers, is **identical** pixel
  for pixel. Chunks from workers of one kind will match.
- Graphics card against software: 80 to 90% of pixels differ slightly (mean 2 to 4 of 255) and
  1 to 4% by more than 8 of 255, mostly lettering edges (Linux and macOS draw fonts differently)
  and fine window textures. **One film must be drawn on one kind of machine**, with the same
  image, fonts and Chromium for every chunk and for the draft.
- A frame drawn mid-run and the same frame drawn first by a fresh Chrome differed in about 800
  pixels, all in a heads-up display element whose state depended on earlier frames. **A scene
  must depend only on the time**; the pipeline needs a test that draws a frame both ways and
  compares.

## Faults in the first attempt (kept so they are not repeated)

- The page fetched a JSON file that had not been copied; `window.ready` never became true and the
  run sat idle for ten minutes. A render must fail fast with the page's own error.
- Playwright's default 30-second limit on a screenshot failed most runs once frames took longer.
  The frame capture needs its own, generous limit.
- Docker Desktop on macOS could not mount a folder macOS had not granted it access to; the test
  ran from a copy.

## Not yet tried

- Mesa's software renderer (llvmpipe) in place of SwiftShader. Microlink reports about 4 times
  faster alone and 2 times under load for a 3D page (their claim; see
  https://microlink.io/blog/webgl-without-a-gpu, read 2026-12-04). It needs `--use-angle=gl`, a
  virtual display (Xvfb), `LIBGL_ALWAYS_SOFTWARE=1` and a recent Mesa; `--disable-gpu` or
  `--in-process-gpu` silently undo it, and with no display WebGL silently falls back to a flat
  picture, so the renderer in use must be asserted.
- Which pass of a frame costs the most in software (the scene, shadows, the motion-blur
  repeats, the finishing pass), and what the 0.7 s of scene preparation is.
- Half-size frames for drafts.
- A rented x86 machine, and a rented machine with an NVIDIA card passed into the container.
