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
| `src/driver.js` | Loads the film named in `?film=`, builds it, exposes the frame contract below, draws motion blur. |
| `src/post.js` | The finishing pass: depth layers drawn apart, near and far blurred, glow from lights only, grade, vignette, grain. `LAYER`, `setLayer`, `GRADE`. |
| `src/mat.js` | Materials: `flat` (two tones), `two`, `edge` (the dark outline), `plain`, `glow`; the shared `KEY` light. |
| `src/figure.js` | The stick figure: `figure`, `pose`, `mixPose`, `POSES`, `runPose`, `walkPose`, `standOn`. |
| `src/world.js` | `skyDome`, `ground`, `road`, shape makers, `withEdges`, `canvasTex`. |
| `src/city.js` | `buildings` (thousands in one draw, windows in the shader), `instPlain`, `car`, `palm`. |
| `src/letters.js` | Lettering: `hook`, `caption`, `readout`, `tag`, `txt`; `resetCanvas`. |
| `src/words.js` | The voice's clock from word timings: `at(phrase)`, `atEnd(phrase)`, `current(t)`. |
| `src/things.js` | On-screen boxes of named things; `SAFE`. |
| `src/math.js` | Easing (`seg`, `sm`, `pop`…), `rnd` (seeded, order-free), `seeded` (build time only). |
| `films/sample/` | A 7-second sample film (`film.js`) and its word timings (`words.json`, a fixture: there is no voice file). |
| `tools/page.mjs` | Opens a film's page in headless Chrome (`openPage`), takes a still (`still`), compares two PNGs (`diffPngs`); exported for `worker/`. |
| `tools/still.mjs` | `node engine/tools/still.mjs [--film /engine/films/sample/film.js] [--out out/stills] 0.5 3.3` → PNGs. |

Tests: `tests/engine-contract.spec.ts` (`npm test`).

## The frame contract

**A film** is an ES module, served under the repository root, exporting:

```js
export async function build(E) {           // E: everything the engine offers (see GUIDE.md)
  // build the scene once: objects, materials, word timings
  return {
    end: 7.0,                               // length in seconds
    shots: [[0, 'hook'], [2.45, 'rise'], [4.95, 'land']],   // [start time, name], first at 0
    pose(t) {                               // set EVERY object, the camera and options for time t
      return { scene, camera, mb: 1, shutter: 1 / 60, bgBlur: 0, fgBlur: 0, grade: {}, info: {} };
    },
    letter(t, L) { L.caption(t, words); },  // optional: lettering over the picture at time t
  };
}
```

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
| `window.things` | The last frame's `things`. |
| `window.engineRenderer` | The WebGL renderer string (tells a graphics card from SwiftShader). |

`things` lists every object the film marked with `E.markThing(obj, name)` that is in the scene and
visible: `{ name, frac, box: [x0, y0, x1, y1] | null, safe }`; `frac` is the share of its points inside
the frame, `safe` whether its box lies inside `SAFE` (x 90–950, y 360–1330: clear of the hook and
readout band, the caption band, the bottom fifth and the platforms' buttons on the right). `letters` is
the lettering drawn this frame with its boxes. `offLayer` names visible meshes not on an engine layer
(they are never drawn; it should be empty).

**A frame depends only on `t`.** Drawing frame `t` in a fresh page and drawing it after any other
frames give the same pixels; the render pipeline splits a film into chunks drawn by separate browsers
and relies on it. That means: no state carried between frames, no `Math.random()`, no clock
(`Date`, `performance.now`), and every value set in `pose(t)` and `letter(t)` every time. The driver
also puts back what it owns before each frame: the 2D canvas is fully reset, and the grade starts
from `GRADE`.

Why the canvas reset: in the film this engine came from, a hint on the left-hand scale was drawn
differently depending on which frames came before. The caption's lettering set the canvas's letter
spacing and line join without restoring them; the next frame's scale drew a "?" (with no spacing of
its own set) and an arrowhead with whatever the previous caption had left, and the caption's spacing
changes with its size from frame to frame. Re-measured on 2026-12-04: a frame drawn first by a fresh
page and the same frame drawn after the 1.5 s before it differed in 843 pixels at one time and 14 at
others, every one inside the scale (x 72–171). Here every lettering helper saves and restores, the driver
resets the canvas before each frame, and the test draws frames both ways and compares (put the leak
back and it fails on exactly that glyph).

## Running it

```
node engine/tools/still.mjs 0.6 3.3 6.4          # stills of the sample film to out/stills/
npm test -- tests/engine-contract.spec.ts        # the contract tests
```

`ENGINE_BROWSER` picks the browser for both:

- `chrome` (default): system Chrome through Playwright's `channel: 'chrome'`, on the graphics card if
  there is one (Metal on a Mac). For a developer's machine.
- `swiftshader`: Playwright's bundled Chromium drawing in software, flags `--use-angle=swiftshader
  --enable-unsafe-swiftshader --ignore-gpu-blocklist --no-sandbox`. For the Linux image
  `mcr.microsoft.com/playwright:v1.63.0-noble`.

`openPage` fails at once with the page's own message if the film throws, a file is missing (any
response of 400 or more, e.g. word timings not copied), or a request fails; otherwise it waits up to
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
