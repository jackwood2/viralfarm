// Argument checks for the engine's helpers and the film contract. A wrong argument stops the page with a
// message saying what was wrong and what the right form is, instead of building a broken shape silently
// (a cylinder given a material where a height belongs came out with no size and vanished).

/** Throws `${where}: ${msg}` unless ok. */
export function need(ok, where, msg) { if (!ok) throw new Error(`${where}: ${msg}`); }
export const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
export const isPos = (x) => isNum(x) && x > 0;
export const isMat = (m) => !!(m && m.isMaterial);
export const isColour = (c) => (typeof c === 'string' && c.length > 0) || (typeof c === 'number' && Number.isFinite(c)) || !!(c && c.isColor);
/** A short, readable picture of a value for an error message. */
export function show(x) { if (x && x.isMaterial) return `a material (${x.type})`; if (x && x.isObject3D) return `a ${x.type}`; try { const s = JSON.stringify(x, (k, v) => (v && v.isObject3D ? `[${v.type}]` : v && v.isMaterial ? `[${v.type}]` : typeof v === 'function' ? '[function]' : v)); return s === undefined ? String(x) : s.length > 120 ? s.slice(0, 117) + '...' : s; } catch { return String(x); } }

const SHAPE = 'build(E) must return { end: seconds, shots: [[0, "first"], [2.4, "second"], [4.9, "third", "continuous"], ...], pose(t) { ... return { scene, camera } }, letter(t, L) { ... } (optional) }';

/** Validates what a film's build() returned; throws a message naming the fault and the right shape. */
export function checkFilm(F, url) {
  const w = url;
  need(F && typeof F === 'object', w, `build() returned ${show(F)}. ${SHAPE}`);
  need(isPos(F.end), w, `end must be the film's length in seconds (a number above 0), not ${show(F.end)}. ${SHAPE}`);
  need(Array.isArray(F.shots) && F.shots.length > 0, w, `shots must be a non-empty list of [start time, name] pairs, not ${show(F.shots)}. ${SHAPE}`);
  const names = new Set();
  F.shots.forEach((s, i) => {
    need(Array.isArray(s) && (s.length === 2 || s.length === 3), w, `shots[${i}] is ${show(s)}; each shot is [start time in seconds, name], e.g. [2.4, "rise"] (a shot ends where the next starts), or [2.4, "rise", "continuous"] for a shot the camera moves into without a cut`);
    need(s.length === 2 || s[2] === 'cut' || s[2] === 'continuous', w, `shots[${i}]'s third item is ${show(s[2])}; it is "cut" (the default: the picture changes sharply at the shot's start) or "continuous" (no cut: the camera moves on into the shot)`);
    need(isNum(s[0]) && s[0] >= 0 && s[0] < F.end, w, `shots[${i}] starts at ${show(s[0])}; a start is a number from 0 up to (not including) end = ${F.end}`);
    need(typeof s[1] === 'string' && s[1].trim().length > 0, w, `shots[${i}]'s name is ${show(s[1])}; the second item is the shot's name as text, e.g. [${s[0]}, "rise"], not its end time`);
    need(!names.has(s[1]), w, `two shots are named "${s[1]}"; names must differ`);
    names.add(s[1]);
    if (i > 0) need(s[0] > F.shots[i - 1][0], w, `shots must be in time order with different starts: shots[${i}] starts at ${s[0]}, after shots[${i - 1}] at ${F.shots[i - 1][0]}`);
  });
  need(F.shots[0][0] === 0, w, `the first shot must start at 0, not ${F.shots[0][0]}`);
  need(typeof F.pose === 'function', w, `pose must be a function pose(t) that sets every object for time t and returns { scene, camera, ... }. ${SHAPE}`);
  need(F.letter === undefined || F.letter === null || typeof F.letter === 'function', w, `letter, if given, must be a function letter(t, L) that draws the lettering, not ${show(F.letter)}`);
}

/** Validates what pose(t) returned. */
export function checkPose(r, t) {
  const w = `pose(${t})`;
  need(r && typeof r === 'object', w, `returned ${show(r)}; it must return { scene, camera, mb?, shutter?, bgBlur?, fgBlur?, midBlur?, grade?, info? }`);
  need(r.scene && r.scene.isScene, w, `scene must be a THREE.Scene (new E.THREE.Scene()), not ${show(r.scene)}`);
  need(r.camera && r.camera.isCamera, w, `camera must be a THREE camera (E.camera(fov)), not ${show(r.camera)}`);
  need(r.mb === undefined || (Number.isInteger(r.mb) && r.mb >= 1 && r.mb <= 16), w, `mb (motion-blur sub-frames) must be a whole number from 1 to 16, not ${show(r.mb)}`);
  need(r.shutter === undefined || (isPos(r.shutter) && r.shutter <= 0.25), w, `shutter must be seconds above 0 and at most 0.25, not ${show(r.shutter)}`);
  for (const k of ['bgBlur', 'fgBlur', 'midBlur']) need(r[k] === undefined || (isNum(r[k]) && r[k] >= 0), w, `${k} must be pixels (0 or more), not ${show(r[k])}`);
  need(r.grade === undefined || (r.grade && typeof r.grade === 'object'), w, `grade must be an object such as { sat: 1.1 }, not ${show(r.grade)}`);
}
