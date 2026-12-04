# Writing a short against this engine

You are writing one film: a module `film.js` that exports `async function build(E)` and returns
`{ end, shots, pose(t), letter(t, L) }` (the contract is in `README.md`). `E` holds every part below.
Start from `films/sample/film.js`, which uses most of them in 80 lines.

## What makes a short hold attention

1. **Frame one shows the idea already happening, big.** Not the moment before it, not a title over
   an empty place: the hero mid-jump, the pet already giant. The first word is on frame one.
2. **The hook is on screen in the first second**: `L.hook([line1, line2])` at the top, readable with
   the sound off, gone by the end of the first shot. Captions run under it from the first word.
3. **A new picture for every phrase** (three to six words): a cut, a new angle or a new event. Three
   or more shots in the first eight seconds; something moves in the first second of every shot.
4. **Fast pace, nothing still.** The camera always moves (a push, a crane, an orbit), easing but
   never stopping. Neighbouring shots differ in size or angle. Use the 3D: move through depth.
5. **What the words name is on screen, whole, inside the safe area while it is said.** Mark it
   (`E.markThing(obj, 'the car')`) and check `renderAt(...).things`: `frac` near 1 and `safe` true from
   the word's start. Keep the hero out of the caption band and the top band (`E.SAFE`).
6. **Every change the words name happens on the subject, as it is said**: cue it with
   `words.at('car')`, not a typed number, so a new voice take moves it.
7. **The biggest picture comes early**; the last shot is the biggest event, not the hero after it.
8. **One readout** (a height, a count) counting live while it changes; one at a time on screen.
9. **Colour that pops**: saturated walls and sky, no big grey or white areas. The grade adds a little.

## The parts (`E.…`)

**Scene.** `E.skyDome(stops)` (a sky by height; never pass through grey-violet), `E.ground()`,
`E.road(length, width, z)`, `E.buildings([[x, z, w, h, d, colour, kind], ...])` (thousands are cheap;
kind 0 brick and shops, 1 glass tower, 2 old brick, 3 wooden), `E.car(colour)` (faces +x, roof height
in `userData.roof`), `E.palm(h, seed)`, `E.instPlain(geometry, items)` for many small things.
Shapes: `E.box`, `E.ball`, `E.cyl`, `E.placed(mesh, x, y, z)`; give light things a dark outline with
`E.withEdges(group, width)`. Materials: `E.flat(lit, shade)` or `E.two(colour)` (two tones, never
smooth shading), `E.plain(colour)`, `E.edge(width)`, `E.glow(material)` for lights. Units are metres.

**Layers.** Everything must be on a layer or it is not drawn: `E.setLayer(obj, E.LAYER.MID)`
(sky helpers do it for you). `BG` is blurred and the only thing that glows, `MID` is the sharp world,
`FG` is blurred near things at the frame's edge, `YOU` is the hero alone in front of a backdrop it
never touches. Whatever the hero touches shares its layer (usually `MID`). `renderAt().offLayer`
lists what you forgot.

**The figure.** `const me = E.figure(1.8)` (metres tall, faces +z). Every frame:
`E.pose(me, E.POSES.leap)`, or blend `E.mixPose(E.POSES.float, E.POSES.flung, k)`, or move
`E.runPose(distance / 2.4)` / `E.walkPose(distance / 1.5)`. Put feet on things with
`E.standOn(me, point, yaw, pose)`: it solves contact so nothing floats or sinks. Poses: stand,
startled, lookUp, crouch, leap, float, flung, land, pleased, shrug, reach, recoil. A pose is one clear
line from head to foot, not symmetrical; the hero reacts with his body to every result.

**Time.** `const words = await E.loadWords(new URL('./words.json', import.meta.url))`;
`words.at('phrase')` is when it starts, `words.atEnd('phrase')` when it ends. Easing:
`E.seg(t, a, b)` (0 before a, 1 after b, smooth), `E.sm`, `E.mix(a, b, k)`, `E.pop` (overshoot and
settle), `E.easeOut`, `E.clamp`.

**Camera and blur.** Set position, aim, fov and `updateProjectionMatrix()` in every `pose(t)`. For a
fast move return `mb: 5, shutter: 1 / 60`: the frame becomes the average of five sub-frames. Return
`grade: { sat, con, gLo, gHi, gAmt, ... }` to change the look of one shot (see `GRADE`).

**Lettering.** In `letter(t, L)`: `L.hook(['WHAT IF ONE JUMP', 'CLEARED A TOWER?'], alpha)`,
`L.caption(t, words, { yellow: new Set(['jump', 'car']) })` (the word being said, the key ones
yellow), `L.readout('HEIGHT', '63 M', alpha)` (top band, after the hook has gone),
`L.tag('CHEEK POUCHES', x, y)` (a label with a line to a point; get the point with
`E.project(worldPoint, camera)`). Capitals, short.

```js
// look(p, q, fov) is the sample's own four-line camera helper
pose(t) {
  const y = 2 + 11 * t;                          // already in the air on frame one
  E.pose(me, E.mixPose(E.POSES.leap, E.POSES.float, E.seg(t, 0, 1.5)));
  me.position.set(0, y, -2);
  look(E.V(-5, y + 0.2, 10), E.V(0, y + 1, -2), 40);
  return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0 };
},
```

## A frame depends only on t

The page may draw frames in any order, in several browsers at once. So, inside `pose` and `letter`:

- **Set everything, every frame**: every object's position, rotation, scale, visibility, pose, every
  uniform or colour you ever change, the camera. Start `pose(t)` by putting back anything an earlier
  shot changes (`car.scale.set(1, 1, 1)`), then let the current shot change it.
- **No `Math.random()`, `Date.now()`, `performance.now()`**, no counters, no "previous position", no
  physics stepped from the last frame. Compute positions from `t` directly (a fall is
  `y0 - 4.9 * a * a`).
- **Randomness is seeded**: `E.rnd(i)` gives the same number for the same `i`; for flicker use
  `E.rnd(i + Math.floor(t * 30))`. `E.seeded(seed)` gives a stream, but only while building the scene
  in `build`, never inside a frame.
- **Don't leave canvas settings behind**: draw lettering only with `L`'s helpers, or wrap your own 2D
  drawing in `o.save()` / `o.restore()`.

The test `tests/engine-contract.spec.ts` draws frames fresh and after others and compares the pixels;
run the same check on your film.

## What is expensive

Inside the render container frames are drawn in software: a heavy frame with motion blur took about
12 seconds on two cores in our benchmark, against under a second on a graphics card. Cost grows with: the number of motion-blur sub-frames (`mb` multiplies the whole frame; use it
only on fast moves); blur on `BG`/`FG`/`midBlur` (each a full-screen pass); the fragment work of
large surfaces close to the camera; many separate meshes (use `E.buildings` / `E.instPlain`, one draw
for thousands); huge vertex counts on things marked with `markThing` (sampled, but built once).
Lettering and the scene's JavaScript are cheap by comparison.
