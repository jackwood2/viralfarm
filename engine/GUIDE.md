# Writing a short against this engine

You write one film: a folder with `film.js` and `words.json`, served under the repository root. The frame
is 1080 × 1920 pixels; the world is in metres, +y up. Everything you need is on this page.

## The whole contract, as a minimal complete film

```js
// film.js
export async function build(E) {                       // E holds every helper below; E.THREE is three.js
  const words = await E.loadWords(new URL('./words.json', import.meta.url));
  const scene = new E.THREE.Scene();
  const cam = E.camera(40);                            // vertical field of view in degrees
  scene.add(E.skyDome([[-1, '#cfe9f7'], [0, '#bfe4f8'], [0.2, '#7cc0ee'], [1, '#2f7fd6']]));
  scene.add(E.ground());
  const me = E.setLayer(E.figure(1.8), E.LAYER.MID); scene.add(me); E.markThing(me, 'you');
  const T2 = words.at('Up');                           // the second shot starts as "Up" is said
  return {
    end: words.end + 0.5,                              // the film's length in seconds
    shots: [[0, 'hook'], [T2, 'rise']],                // [start time, name]: first at 0, in time order,
                                                       // names unique; a shot ends where the next starts
    pose(t) {                                          // set EVERYTHING for time t; never draw
      const y = 2 + 11 * t;                            // already in the air on frame one
      E.pose(me, E.mixPose(E.POSES.leap, E.POSES.float, E.seg(t, 0, 1.5)));
      me.position.set(0, y, 0);
      if (t < T2) E.look(cam, E.V(-4, y, 9), E.V(0, y + 1, 0), 40);
      else E.look(cam, E.V(6, y + 4, 8), E.V(0, y + 1, 0), 40);
      return { scene, camera: cam, mb: t < T2 ? 1 : 5, shutter: 1 / 60, bgBlur: 0, fgBlur: 0 };
    },
    letter(t, L) {                                     // optional: lettering over the picture
      if (t < T2) L.hook(['WHAT IF ONE JUMP', 'CLEARED A TOWER?']);
      L.caption(t, words, { yellow: new Set(['jump']) });
    },
  };
}
```

`words.json` is the voice's timings, in the order spoken (before there is a voice, write your own estimate at
about 2.6 words a second with short pauses at commas; the pipeline replaces it with the voice's real timings,
so time every cue with `words.at(...)`, never with a number):
`[{ "w": "You", "s": 0.05, "e": 0.26 }, { "w": "jump,", "s": 0.28, "e": 0.62 }, ...]` — `w` the word as
written (punctuation allowed), `s` and `e` its start and end in seconds. `words.at('phrase')` is when a
phrase starts, `words.atEnd('phrase')` when it ends, `words.end` when the last word ends. Phrases and the
caption's yellow words are matched ignoring case and punctuation (`'car'` matches `car.`).

`pose(t)` returns `{ scene, camera }` and optionally: `mb` (motion-blur sub-frames, 1 to 16; 1 = none),
`shutter` (seconds the blur spans, e.g. 1/60), `bgBlur` / `fgBlur` / `midBlur` (pixels of blur on the
background, foreground and middle layers; defaults 5, 20, 0), `grade` (this frame's look, below), `info`
(anything you want reported back). The page checks all of this when it loads and stops with a message
saying what is wrong and what the right shape is.

**A shot starts with a cut unless you say otherwise.** The render checks the picture: at each shot's start
it must change sharply (a new angle, a new place), and not on the frames just before or after. A shot the
camera moves into without a cut is written `[T2, 'rise', 'continuous']`; then there must be no hard cut near
it (within a second), and what the shot is about must be on screen from its first frame. The film may load
files only from its own folder (`words.json`, …) and the engine, may not start workers, WebRTC or service
workers, and has no storage (`localStorage` and the rest throw): anything else stops the render.

Check a film, from the repository's top folder (`--film` is the film's URL path under it, e.g.
`/films/taxi/film.js` for `films/taxi/film.js`; `--out` is an ordinary folder path):
`node engine/tools/still.mjs --film /<folder>/film.js --out out/<name> 0.5 3.0` writes stills (only at the
times you give: the default folder `out/stills/` is shared, so name your own);
`node engine/tools/check.mjs --film /<folder>/film.js --things "you,the car"` checks the named things'
framing every 0.25 s (`--step 0.1` for finer), that frames do not depend on order, and the shot list against
the picture exactly as the render does (every cut really cuts; a `'continuous'` shot hides no cut). Stills show
four moments; check sees forty in ten seconds, so it finds the slips between your stills. It also prints, per
shot, advice: **fill** (the share of the safe area with detail in it, and the share covered by named things)
and **motion** (how much the picture's big shapes change per second, and the slowest quarter-second), and the
first second's motion. Aim for: fill at least 0.4 with detail and 0.1 named things; motion at least 60 on
average in every shot, never below 30 for a quarter-second except a deliberate held last beat, and at least
80 in the first second. These are advice, not faults: a weak opening (a still first second, half the frame
empty field) measured 51 and 0.25 there; the sample measures 100 and 0.42. They do not judge a slow drift
over a busy city, which reads as motion. Run check before you call a film done.

## What makes a short hold attention

1. **Frame one shows the idea already happening, big**: the hero mid-jump, not before it. The first word
   is on frame one.
2. **The hook is on screen in the first second**: `L.hook([line1, line2])`, readable with the sound off,
   gone by the end of the first shot. Captions run from the first word.
3. **A new picture for every phrase** (three to six words): a cut, a new angle or a new event. Three or
   more shots in the first eight seconds; something moves in the first second of every shot.
4. **Fast pace, nothing still.** The camera always moves (push, crane, orbit), easing but never stopping.
   Neighbouring shots differ in size or angle. Move through depth.
5. **What the words name is on screen, whole, big enough and inside the safe area while it is said.**
   Mark it (`E.markThing(obj, 'the car')`); `renderAt(...).things` then gives, per frame, `frac` (share
   inside the frame), `box`, `size` (longer side in px), `safe`, `big` and `ok` (all three good). The safe
   area `E.SAFE` is x 90 to 950, y 360 to 1330: below the hook and readout band (top 345 px), above the
   caption band (from 1340) and the bottom fifth, clear of the platforms' buttons on the right. A thing
   must be at least `E.MIN_SIZE` = 120 px on its longer side, and a person (`E.figure`) at least
   `E.PERSON_SIZE` = 240 px (an eighth of the height); both are checked. When the shot is about the person
   alone, frame them at about a fifth of the height (380 px) or more: that is advice, not checked.
6. **Every change the words name happens on the subject as it is said**: cue it with `words.at('car')`.
7. **The biggest picture comes early**; the last shot is the biggest event, not the hero after it.
8. **One readout** counting live while it changes. **Colour that pops**: saturated walls and sky.

## The parts

**Camera.** `E.camera(fov = 40, near = 0.1, far = 5000)` makes it; `E.look(cam, from, to, fov)` places
it at point `from`, aims it at point `to` (both `E.V(x, y, z)`) and sets the field of view. Call
`E.look` in every `pose(t)`. A tall frame is narrow: at 40° it is about 23° wide, so aim at the subject.

*Framing arithmetic* (fov 40°): at distance d metres the frame shows 0.73 d m of height and 0.41 d m of
width. A 1.8 m person is 1.8 / (0.73 d) × 1920 px tall: 380 px at 12.5 m, 240 px at 20 m. A 4.6 m car
side-on fills the safe area's width (860 px) at about 14 m; a person beside it is then about 340 px. Halve
the distance and everything doubles; a wider fov shrinks it. *Aim below the subject*: the safe area's
centre is y 845, about 115 px above the frame's centre, so to put a subject there aim the camera at a point
about 0.06 × 0.73 d m below it (0.6 m at 14 m).

*A camera rising with a subject* keeps its distance: move `from` and `to` up together. *Looking down* at a
subject from height h, the subject's on-screen size follows the straight-line distance √(h² + d²), not d, and
the ground behind it fills the frame: tilt no steeper than about 45° unless the ground is the point. *Angled
subjects*: a thing turned towards the camera, rolling or tumbling, has a box up to about 1.4 times its side-on
size (a 4.6 m car seen corner-on spans about 6 m): frame it with that margin, or the box leaves `SAFE`.

**Sky and ground.** `E.skyDome(stops)`: each stop is `[elevation, colour]`, elevation from -1 (straight
down) through 0 (the horizon) to 1 (straight up), in rising order, at least two. Avoid going from blue to
orange directly (it passes through grey-violet). `E.ground(size = 2000, lit, shade)`: flat at y = 0.
`E.road(length, width, z, colour)`: runs along the x axis, centred on x = 0 and on the given z.

**City.** `E.buildings(list)`, one draw for thousands: each is `[x, z, width, height, depth, colour,
kind]`, x and z the centre of its footprint, width along x, depth along z, standing on y = 0; kind 0
masonry with shops, 1 glass tower, 2 old brick, 3 wooden house. `E.car(colour, kind = 'saloon')` ('taxi',
'pickup'): 4.6 m long, faces +x, wheels on y = 0, roof height in `car.userData.roof`. `E.palm(height,
seed)`. `E.instPlain(geometry, [[x, y, z, sx, sy, sz, colour, yaw], ...])` for many small things.

**Shapes** (centred on their origin; sizes in metres above 0): `E.box(width, height, depth, material)`,
`E.ball(radius, material)`, `E.cyl(radiusTop, radiusBottom, height, material, sides = 16)` (upright; a
coin is `E.cyl(0.25, 0.25, 0.05, m)` turned with `rotation.x = Math.PI / 2`), `E.placed(object, x, y, z)`.
Materials: `E.two(colour)` (lit and shade tones from one colour), `E.flat(lit, shade)`, `E.plain(colour)`
(unlit, for lights and small parts), `E.glow(material)` (adds light). Never smooth shading.
`E.withEdges(group, width)` gives light things the dark outline; `width` is in the object's own units,
about 1 to 3 % of its size (0.02 for a car, 0.005 for a coin). Too big a width is refused, and parts
smaller than four widths get no outline (otherwise a small spinning part draws long stray arcs).
Wrong arguments to any helper stop the page with a message naming the helper and the right form.

**Layers.** Everything must be on a layer or it is not drawn: `E.setLayer(obj, E.LAYER.MID)` after the
object is built (sky, ground, road, buildings, cars and palms come on `MID` or `BG` already). `BG` is
blurred and is the only layer that glows; `MID` is the sharp world; `FG` is blurred near things at the
frame's edge; `YOU` is the hero alone in front of a backdrop it never touches. Whatever the hero touches
shares its layer. `renderAt().offLayer` lists what you forgot.

**The figure.** `E.figure(height)` in metres; it faces +z (turn it with `rotation.y`). Every frame:
`E.pose(fig, pose)` with a pose from `E.POSES` (stand, startled, lookUp, crouch, leap, float, flung, land,
pleased, shrug, reach, recoil), a blend `E.mixPose(a, b, k)`, or `E.runPose(distance / 2.4)` /
`E.walkPose(distance / 1.5)`. A pose is `{ lean, tilt, head, turn, sway, drop, armL, armR, legL, legR }`,
angles in degrees: `lean` bends the body forward at the waist (negative: back), `sway` bends it sideways,
`head` nods (negative looks up), `turn` turns the head, `tilt` tilts it to the side, `drop` lowers the hips
(in head widths; the figure is 5 tall); each limb is `[forward, out, bend]`: swing towards the front, swing
away from the body, bend at the elbow or knee. A pose sets every joint; to adjust one, copy and change it
(`{ ...E.runPose(ph), lean: 30 }`; `runPose(ph, { lean })` takes it as an option) or blend two with
`mixPose`. Forward lean and leg swing happen in the figure's own side view: seen head-on a run reads as a
walk and a lean is invisible, so film a run from the side or three-quarters. `E.standOn(fig, E.V(x, surfaceY, z), yaw, pose)`
puts its lowest point on a surface: use it for feet on a floor, roof or car.

**Time and easing.** `E.seg(t, a, b)` is 0 before a, 1 after b, smooth between; `E.lin` the same,
straight; `E.mix(a, b, k)`; `E.sm`, `E.pop` (overshoot and settle), `E.easeOut`, `E.easeIn`, `E.clamp`.

**Lettering**, in `letter(t, L)`: `L.hook(['LINE ONE', 'LINE TWO'], alpha)` at the top;
`L.caption(t, words, { yellow: new Set([...]) })` the word being said, at y 1430; `L.readout('HEIGHT',
'63 M', alpha)` in the top band once the hook is gone; `L.tag('THE CAR', x, y, dx, dy)` a label with a
line to a screen point, from `E.project(worldPoint, cam)` (returns `[x, y, depth]`). Short capitals.

**Look.** Return `grade: { ... }` from `pose` to change one shot: `sat` (1.25), `con` (1.1), `vig` (0.3),
`grain`, `glow`, `tint` + `tintAmt`, `dim`, `lift`, `gLo` + `gHi` + `gAmt` (shadows and highlights towards
two colours, e.g. a golden afternoon `{ gLo: '#3b2c46', gHi: '#ffe6bf', gAmt: 0.16 }`). It applies to that
frame only.

## A frame depends only on t

Frames are drawn in any order, in several browsers at once. In `pose` and `letter`:
- **Set everything, every frame**: positions, rotations, scales, visibility, poses, the camera, any
  material value you change. Start `pose(t)` by putting back what any shot changes
  (`car.scale.set(1, 1, 1)`), then let the current shot change it.
- **No `Math.random()`, `Date.now()`, `performance.now()`**, no counters, no "previous position", no
  physics stepped from the last frame: compute from `t` (a fall is `y0 - 4.9 * a * a`).
- **Seeded randomness**: `E.rnd(i)` gives the same number in 0..1 for the same `i`; for flicker use
  `E.rnd(i + Math.floor(t * 30))`. `E.seeded(seed)` returns a generator for use in `build` only.

## What is expensive

In the render container frames are drawn in software: a heavy frame with motion blur took about 12 s on
two cores, against under a second on a graphics card. **Motion blur**: `mb` sub-frames are spread over
`shutter` seconds and averaged; each is a whole extra drawing, so `mb: 6` costs six frames. Too few for the
motion and you see separate ghost copies (`mb: 3` on a fast pass did): keep the movement between
sub-frames under about 15 px, i.e. `mb` ≈ on-screen pixels moved in `shutter` ÷ 15, usually 6 to 8 with
`shutter: 1/60` on a fast move, and `mb: 1` on anything slow. Cost also grows with blur passes (`bgBlur`, `fgBlur`, `midBlur`), large surfaces close to the
camera, and many separate meshes (use `E.buildings` / `E.instPlain`). Lettering is cheap.
