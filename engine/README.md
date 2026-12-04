# engine/ — the launch style's code-video engine

The engine a film's scene code is written against (`A5`, `REQ-TECH-14`): a three.js page that draws
any frame of a vertical 1080 × 1920 film on request, in a flat-shaded stick-figure look with lettering
over the picture. It was extracted from the engine Yesh wrote for his own short films, keeping only the
reusable parts; the sample film here is new.

The agent that writes films reads **`GUIDE.md`** (how to make a short with these parts). This file is
the contract the render pipeline and the tests rely on.

## Files

| Path | What |
|---|---|
| `index.html` | The page: a WebGL canvas (`#c`) with a 2D lettering canvas (`#o`) over it. Loads three.js from `/node_modules/three/…`, so it must be served from the repository root. |
| `src/driver.js` | Loads the film named in `?film=`, builds it, validates it, exposes the frame contract below, draws motion blur; `E.camera`, `E.look`. |
| `src/check.js` | Validation of the film contract and of every helper's arguments: a wrong argument stops the page with a message naming the right form. |
| `src/post.js` | The finishing pass: depth layers drawn apart, near and far blurred, glow from lights only, grade, vignette, grain. `LAYER`, `setLayer`, `GRADE`. |
| `src/mat.js` | Materials: `flat` (two tones), `two`, `edge` (the dark outline), `plain`, `glow`; the shared `KEY` light. |
| `src/figure.js` | The stick figure: `figure`, `pose`, `mixPose`, `POSES`, `runPose`, `walkPose`, `standOn`. |
| `src/world.js` | `skyDome`, `ground` (cut into squares of at most `GROUND_CELL`, 50 m: see below), `road`, shape makers, `withEdges`, `canvasTex`. |
| `src/city.js` | `buildings` (thousands in one draw, windows in the shader), `instPlain`, `car`, `palm`. |
| `src/letters.js` | Lettering: `hook`, `caption`, `readout`, `tag`, `txt`; `resetCanvas`. |
| `src/words.js` | The voice's clock from word timings: `at(phrase)`, `atEnd(phrase)`, `current(t)`. |
| `src/things.js` | On-screen boxes of named things; `SAFE`, `MIN_SIZE`, `PERSON_SIZE`. |
| `src/math.js` | Easing (`seg`, `sm`, `pop`…), `rnd` (seeded, order-free), `seeded` (build time only). |
| `films/sample/` | A 7-second sample film (`film.js`) and its word timings (`words.json`, a fixture: there is no voice file). |
| `films/contract/` | A 3-second test film, not a short: a ball on a known path (so a test can check the frame drawn for t shows the scene at t, to one frame) and a second shot that overrides the grade, uses motion blur and a tag (state a later frame must not inherit). |
| `tools/page.mjs` | Opens a film's page in headless Chrome (`openPage`), takes a still (`still`), compares two PNGs (`diffPngs`); exported for `worker/`. |
| `tools/still.mjs` | `node engine/tools/still.mjs [--film /engine/films/sample/film.js] [--out out/stills] 0.5 3.3` → PNGs. |
| `tools/check.mjs` | `node engine/tools/check.mjs --film /path/film.js [--things "you,the car"]`: layers, framing of named things every 0.25 s, and four frames drawn fresh against mid-run. Exit 1 on a fault. |
| `THIRD-PARTY.md` | Notices: the blur shader's constants (glsl-fast-gaussian-blur, MIT), three.js (MIT), playwright-core (Apache-2.0). |

Tests: `tests/engine-contract.spec.ts` (`npm test`).

## The frame contract

**A film** is an ES module, served under the repository root, exporting (it may load files only from its
own folder and the engine: see "The fence" below):

```js
export async function build(E) {           // E: everything the engine offers (see GUIDE.md)
  // build the scene once: objects, materials, word timings
  return {
    end: 7.0,                               // length in seconds
    shots: [[0, 'hook'], [2.45, 'rise', 'continuous'], [4.95, 'land']],   // [start time, name, kind?], first at 0
    pose(t) {                               // set EVERY object, the camera and options for time t
      return { scene, camera, mb: 1, shutter: 1 / 60, bgBlur: 0, fgBlur: 0, grade: {}, info: {} };
    },
    letter(t, L) { L.caption(t, words); },  // optional: lettering over the picture at time t
  };
}
```

`end` is a number above 0; `shots` a non-empty list of `[start, name]` pairs, the first at 0, starts
rising and below `end`, names non-empty and unique text; `pose` a function; `letter` a function or
absent. A shot may carry a third item, its kind: `'cut'` (the default: the picture changes sharply at the
shot's start) or `'continuous'` (the camera moves on into the shot without a cut). The render pipeline's
sync check (`worker/cuts.mjs`) measures the picture at every declared cut and refuses a film whose picture
does not cut there. The page checks this (and the word timings' format, and what `pose` returns) when it loads, and
fails with a message saying what is wrong and what the right shape is, e.g. `shots[0]'s name is 0.5; the
second item is the shot's name as text, e.g. [0, "rise"], not its end time`.

`pose(t)` may be called several times per frame (once per motion-blur sub-frame, then at `t`); it must
not draw. `mb` is the number of sub-frames averaged over `shutter` seconds (1 = no blur). `grade`
overrides `GRADE` for this frame only. `info` is copied into `renderAt`'s result.

**The page** is `/engine/index.html?film=<path of the film module>` and exposes:

| Global | Meaning |
|---|---|
| `window.renderAt({ t, noDraw })` | Draws the frame at `t` seconds (the voice's clock). With `noDraw: true` it only poses the scene: nothing on screen changes. Returns `{ t, shot, drawn, things, letters, offLayer, ...info }`. |
| `window.ready` | `true` once the film is built and frame 0 drawn. |
| `window.engineError` | A message instead, if loading or building failed (also logged as `[engine] …`). |
| `window.filmEnd` | The film's length in seconds. |
| `window.shotTimes` | `[[t0, name], ...]`, sorted. |
| `window.shotKinds` | `{ name: 'cut' \| 'continuous' }` for every shot. |
| `window.engineScale` | The drawing scale (below). |
| `window.things` | The last frame's `things`. |
| `window.engineRenderer` | The WebGL renderer string (tells a graphics card from SwiftShader). |

`things` lists every object the film marked with `E.markThing(obj, name)` that is in the scene and
visible: `{ name, frac, box: [x0, y0, x1, y1] | null, size, min, safe, big, ok }`; `frac` is the share of its
points inside the frame, `size` the box's longer side in pixels, `safe` whether the box lies inside
`SAFE` (x 90–950, y 360–1330: clear of the hook and readout band, the caption band, the bottom fifth and
the platforms' buttons on the right), `min` the size it must reach (`PERSON_SIZE`, 240 px, for a figure
from `E.figure`; `MIN_SIZE`, 120 px, for anything else), `big` whether `size` is at least `min`, and `ok`
whether it is shown properly (`frac` ≥ 0.9, `safe` and `big`). `letters` is
the lettering drawn this frame with its boxes. `offLayer` names visible meshes not on an engine layer
(they are never drawn; it should be empty).

**A frame depends only on `t`.** Drawing frame `t` in a fresh page and drawing it after any other
frames give the same pixels; the render pipeline splits a film into chunks drawn by separate browsers
and relies on it. That means: no state carried between frames, no `Math.random()`, no clock
(`Date`, `performance.now`), and every value set in `pose(t)` and `letter(t)` every time. The driver
also puts back what it owns before each frame: the 2D canvas is fully reset, and the grade starts
from `GRADE` (which is frozen, and an unknown grade setting is refused).

Why the canvas reset: in the film this engine came from, a hint on the left-hand scale was drawn
differently depending on which frames came before. The caption's lettering set the canvas's letter
spacing and line join without restoring them; the next frame's scale drew a "?" (with no spacing of
its own set) and an arrowhead with whatever the previous caption had left, and the caption's spacing
changes with its size from frame to frame. Re-measured on 2026-12-04: a frame drawn first by a fresh
page and the same frame drawn after the 1.5 s before it differed in 843 pixels at one time and 14 at
others, every one inside the scale (x 72–171). Here every lettering helper saves and restores, the driver
resets the canvas before each frame, and the test draws frames both ways and compares (put the leak
back and it fails on exactly that glyph).

What the contract test proves, and how that was checked: it was run against broken copies of the engine
(2026-12-04, under the ignored `tmp/`). It goes red for an engine that draws only once a second (on the
no-draw data, and, when only the drawing is broken, on the drawn ball being 113.6 px from where its path
puts it), for a page that opens a WebSocket to an outside host (`wss://example.com/leak` reported), and
for a grade carried from one shot into later frames (2,040,441 px differ); an unbroken copy passes.

**The drawing scale.** `/engine/index.html?film=…&scale=0.5` (and `openPage({ scale })`) draws the frame
at that share of 1080 × 1920 (rounded to even pixels): the WebGL canvas's and the lettering canvas's drawing
buffers and every render target of the finishing pass are that size, and the stage and canvases are laid out at
that size in the page's top-left corner. The window itself stays 1080 × 1920 at every scale (`innerWidth`,
`innerHeight`, `devicePixelRatio` 1), and a frame (`still`) is the drawing-size rectangle of the screen at the
top-left corner. Everything a film sees stays in 1080 × 1920 units
(`E.W`, `E.H`, `SAFE`, the things' and letters' boxes, `E.project`), blur sizes are fractions of the frame,
and lettering is drawn through a scaled transform with its shadows scaled to match, so the composition is
the same at any scale. Drafts use it (`REQ-TECH-39`). Grain and one-pixel lines are per pixel, so they are
relatively coarser in a smaller drawing. Two engine faults made the sample's draft differ from its full-size
picture, both fixed on 2026-12-04 (found on an x86 Linux machine; `tests/req-tech-39.spec.ts` › "the sample's last
shot"): the ground was two triangles kilometres across, whose depth, once cut by the camera's near plane, came out
too coarse in SwiftShader for the road 2 cm above it, so the road vanished in patches that changed with the drawing
size (the ground is now cut into squares of at most 50 m; a film's own large flat surface just under another should
be cut up the same way); and the buildings' window seed was an interpolated value fed to a sine hash, so lit
windows scattered differently at each size (now a `flat` value, the same over the whole building).

**The fence** (`REQ-TECH-38`, on by default in `openPage`). The local server serves only `/engine/`,
`/node_modules/three/` and the film's own folder (the folder of its URL path), resolving links to their real
paths, and answers everything else 404. In the browser, every request to anything else (from the page, an
iframe or a beacon; to the local server or another address) is refused before it is sent, and every
WebSocket is refused. A script run before the film in every frame refuses what the interception cannot follow
everywhere: dedicated and shared workers, service workers and WebRTC (`RTCPeerConnection`) are refused at
construction, and storage (`localStorage`, `sessionStorage`, IndexedDB, the Cache API, cookies) is unavailable,
so no state outlives a page. Behind that, Chromium is started so it resolves no host name
(`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`), uses no proxy, and lets WebRTC use no
unproxied UDP. Before the page is ready a refusal fails `openPage` with the address (or the refused
constructor); after it, it is added to the returned `blocked` list. What remains: a connection to an IP
literal by a channel none of the above sees (none of the 28 the Verifier tried); WebRTC's lower layers if a
film could reach them without `RTCPeerConnection`. The worker container's lack of any network (`REQ-TECH-43`)
is what closes those. `openPage({ fence: false })` turns the fence off, for tools only.

**A fresh page.** `openPage(...).fresh({ scale })` loads the film again in a new browser context (no storage,
no cache, nothing shared with the first page), in the same browser: what the render pipeline's time check uses
as "drawn first by a fresh browser".

**Fonts in the image.** When the worker image's font configuration exists (`IMAGE_FONTCONFIG`,
`/opt/viralfarm/fontconfig/fonts.conf`: the system's with every user source left out), every browser uses it,
and `HOME` and the XDG folders point at a fresh empty folder made for that browser, so nothing a job writes
can change which fonts are drawn.

## Running it

```
node engine/tools/still.mjs 0.6 3.3 6.4          # stills of the sample film to out/stills/
npm test -- tests/engine-contract.spec.ts        # the contract tests
```

`ENGINE_BROWSER` picks the browser for both:

- `chrome` (default): system Chrome through Playwright's `channel: 'chrome'`, on the graphics card if
  there is one (Metal on a Mac; ANGLE on OpenGL ES through EGL on Linux). For a developer's machine. On Linux,
  Chrome's own default fell back to SwiftShader even with a graphics card (2026-12-04, an NVIDIA RTX 2060, Chrome
  158), and ANGLE on Vulkan lost the page's WebGL context whenever two browsers drew at once; hence EGL.
  `window.engineRenderer` says which renderer a page got. A page whose WebGL context is lost refuses to draw from
  then on (`renderAt` throws, saying so) instead of drawing blank frames.
- `swiftshader`: Playwright's bundled Chromium drawing in software, flags `--use-angle=swiftshader
  --enable-unsafe-swiftshader --ignore-gpu-blocklist --no-sandbox`. For the Linux image
  `mcr.microsoft.com/playwright:v1.63.0-noble`.

`openPage` fails at once with the page's own message if the film throws, a file is missing (any
response of 400 or more, e.g. word timings not copied), a request fails, or the film asks for anything
outside its fence; otherwise it waits up to
`timeout` (default 60 s). `still` has no time limit, since a frame in software can take many seconds.

**One film is drawn by one kind of browser** (and one image and font set), start to end: a graphics
card and SwiftShader differ slightly at lettering edges and fine textures
(`docs/research/render-benchmark-2026-12-04.md`).

## Fonts

The lettering asks for `"Helvetica Neue", Helvetica, Arial, "Liberation Sans", "Nimbus Sans",
sans-serif` at weight 800, all system fonts; nothing is downloaded. On a Mac that is Helvetica Neue.
In the Linux image, fontconfig maps Helvetica and Arial to **Liberation Sans** (installed there;
checked 2026-12-04 with `fc-match` and a still drawn in the image): Chrome draws its Bold, since there
is no heavier weight. If every named font were missing, Chrome would use the image's default
sans-serif, the lettering would change width and its boxes with it, but nothing would fail. Lettering
therefore looks a little different on a Mac and in the image; that is one reason a film is drawn on
one kind of machine.

## Left out of the extraction, deliberately

The source film's story (its shots, sets, animals, the breaking wall, its icons), its voice, sounds,
notes, design sheets, reference images, outputs, backups and check scripts; places tied to its city;
the far-planet depth layer, the night tint, the scale of icons, stamps and the subscribe button
(each film-specific or unused by the launch style's first films); and its debugging switches.
