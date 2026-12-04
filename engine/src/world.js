// Building blocks for places: the sky, the ground, simple shapes with a dark edge, canvas textures.
// Units are metres, +y up.
import * as THREE from 'three';
import { flat, edge } from './mat.js';
import { LAYER, setLayer } from './post.js';
import { need, isNum, isPos, isMat, isColour, show } from './check.js';

const sizes = (sig, names, vals) => vals.forEach((v, i) => need(isPos(v), sig, `${names[i]} must be a size in metres above 0, not ${show(v)}`));
const mat = (sig, m) => need(isMat(m), sig, `the material must be one from E.two(colour), E.flat(lit, shade) or E.plain(colour), not ${show(m)}`);

/** box(width, height, depth, material): a box centred on its origin; sizes in metres. */
export function box(w, h, d, m) { const sig = 'E.box(width, height, depth, material)'; sizes(sig, ['width', 'height', 'depth'], [w, h, d]); mat(sig, m); return new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m); }
/** ball(radius, material, widthSegments = 28, heightSegments = 20): a sphere centred on its origin. */
export function ball(r, m, ws = 28, hs = 20) { const sig = 'E.ball(radius, material, widthSegments?, heightSegments?)'; sizes(sig, ['radius'], [r]); mat(sig, m); need(Number.isInteger(ws) && ws >= 3 && Number.isInteger(hs) && hs >= 2, sig, 'segments must be whole numbers (at least 3 and 2)'); return new THREE.Mesh(new THREE.SphereGeometry(r, ws, hs), m); }
/** cyl(radiusTop, radiusBottom, height, material, sides = 16): an upright cylinder (or cone, one radius 0) centred on its origin; lay it flat with rotation.x = Math.PI / 2. */
export function cyl(r0, r1, h, m, n = 16) {
  const sig = 'E.cyl(radiusTop, radiusBottom, height, material, sides?)';
  need(isNum(r0) && r0 >= 0 && isNum(r1) && r1 >= 0 && r0 + r1 > 0, sig, `the two radii must be metres (0 or more, not both 0), not ${show(r0)}, ${show(r1)}`);
  sizes(sig, ['height'], [h]); mat(sig, m); need(Number.isInteger(n) && n >= 3, sig, `sides must be a whole number of at least 3, not ${show(n)}`);
  return new THREE.Mesh(new THREE.CylinderGeometry(r0, r1, h, n), m);
}
/** placed(object, x, y, z): sets its position and returns it. */
export function placed(o, x, y, z) { const sig = 'E.placed(object, x, y, z)'; need(o && o.isObject3D, sig, `the first argument must be a mesh or group, not ${show(o)}`); need([x, y, z].every(isNum), sig, `x, y, z must be numbers (metres), not ${show([x, y, z])}`); o.position.set(x, y, z); return o; }

/**
 * withEdges(group, width = 0.02): gives every mesh in a group a dark outline, a copy drawn `width` fatter
 * (in the group's own units, normally metres), back faces only. Use about 1 to 3% of the object's size:
 * 0.02 to 0.03 for a car or a person-sized prop, 0.005 for a coin. Flat planes, parts marked
 * userData.noEdge, and parts smaller than four times the width are skipped (an outline fatter than its
 * part draws a blob, and on a small spinning part long stray arcs). A width over a fifth of the whole
 * group's size is refused.
 */
export function withEdges(grp, w = 0.02) {
  const sig = 'E.withEdges(group, width)';
  need(grp && grp.isObject3D, sig, `the first argument must be a mesh or group, not ${show(grp)}`);
  need(isPos(w), sig, `width must be a size above 0 in the group's units, not ${show(w)}`);
  grp.updateMatrixWorld(true);
  const whole = new THREE.Box3().setFromObject(grp), dim = whole.isEmpty() ? 0 : whole.getSize(new THREE.Vector3()).length() / grp.getWorldScale(new THREE.Vector3()).x;
  need(!dim || w <= dim / 5, sig, `width ${w} is too big for a thing about ${dim.toFixed(2)} across (use about 1 to 3% of its size, e.g. ${(dim * 0.02).toPrecision(2)})`);
  const ms = []; grp.traverse((m) => { if (m.isMesh && !m.isInstancedMesh && !m.userData.noEdge && !m.userData.isEdge && m.geometry.type !== 'PlaneGeometry') ms.push(m); });
  const ink = edge(w);
  for (const m of ms) {
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    if (m.geometry.boundingSphere.radius * 2 < 4 * w) continue;
    const e = new THREE.Mesh(m.geometry, ink); e.userData.isEdge = true; m.add(e);
  }
  return grp;
}

/** A texture painted once with a 2D canvas: paint(ctx, w, h). Painting it again each frame is allowed if it repaints all of it. */
export function canvasTex(w, h, paint) {
  need(Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0 && typeof paint === 'function', 'E.canvasTex(width, height, paint)', 'width and height in pixels (whole numbers) and paint(ctx, width, height) a function');
  const c = document.createElement('canvas'); c.width = w; c.height = h; paint(c.getContext('2d'), w, h);
  const tx = new THREE.CanvasTexture(c); tx.anisotropy = 8; return tx;
}

/**
 * A sky: a big sphere coloured by height, on the background layer, kept centred on the camera by the
 * driver every frame. stops: [[elevation -1..1, colour], ...] from below the horizon to straight up.
 * (A scene.background would be drawn into every depth layer and cover the picture.) Avoid stops that
 * pass through grey-violet between blue and orange: turn bands one at a time through a warm tone.
 */
export function skyDome(stops, radius = 5000) {
  const sig = 'E.skyDome([[elevation, colour], ...])';
  need(Array.isArray(stops) && stops.length >= 2, sig, `give at least two stops, each [elevation from -1 (straight down) to 1 (straight up), colour], e.g. [[-1, '#cfe9f7'], [0, '#bfe4f8'], [1, '#2f7fd6']]; not ${show(stops)}`);
  stops.forEach((s, i) => { need(Array.isArray(s) && isNum(s[0]) && s[0] >= -1 && s[0] <= 1 && isColour(s[1]), sig, `stop ${i} is ${show(s)}; each stop is [elevation from -1 to 1, colour such as '#7cc0ee']`); if (i) need(s[0] > stops[i - 1][0], sig, `stops must go upwards: stop ${i} (${s[0]}) is not above stop ${i - 1} (${stops[i - 1][0]})`); });
  const n = stops.length;
  const m = new THREE.Mesh(new THREE.SphereGeometry(radius, 48, 24), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false,
    uniforms: { cols: { value: stops.map((s) => new THREE.Color(s[1])) }, ks: { value: stops.map((s) => s[0]) } },
    vertexShader: 'varying vec3 vD; void main(){ vD = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
    fragmentShader: `uniform vec3 cols[${n}]; uniform float ks[${n}]; varying vec3 vD; void main(){ float y = normalize(vD).y; vec3 c = cols[0]; for (int i = 1; i < ${n}; i++) c = mix(c, cols[i], smoothstep(ks[i - 1], ks[i], y)); gl_FragColor = vec4(c, 1.0); }` }));
  m.renderOrder = -10; m.frustumCulled = false; setLayer(m, LAYER.BG);
  m.userData.follow = (cam) => m.position.copy(cam.position);
  return m;
}

/**
 * Flat ground of `size` metres square at y = 0, on the middle layer. It is cut into squares of at most
 * GROUND_CELL metres (at most 256 a side): two triangles kilometres across, cut by the camera's near plane, got
 * depth too coarse in the software renderer (SwiftShader) for a road 2 cm above them, which then vanished in
 * patches that changed with the drawing size (found 2026-12-04: worker/README.md, the draft comparison).
 */
export const GROUND_CELL = 50;
export function ground(size = 2000, lit = '#a9b2bc', shade = '#8f98a3') {
  need(isPos(size) && isColour(lit) && isColour(shade), 'E.ground(size, lit, shade)', `size in metres above 0 and two colours, not ${show([size, lit, shade])}`);
  const n = Math.min(256, Math.max(1, Math.ceil(size / GROUND_CELL)));
  const g = new THREE.Mesh(new THREE.PlaneGeometry(size, size, n, n).rotateX(-Math.PI / 2), flat(lit, shade));
  return setLayer(g, LAYER.MID);
}

/** road(length, width, z, colour): a straight road running along the x axis, centred on x = 0 and on the given z, with dashed centre marks; it lies 2 cm above the ground so it never flickers through it. */
export function road(length = 600, w = 10, z = 0, col = '#4a4f5c') {
  need(isPos(length) && isPos(w) && isNum(z) && isColour(col), 'E.road(length, width, z, colour)', `length and width in metres above 0, z a number, colour a colour; not ${show([length, w, z, col])}`);
  const g = new THREE.Group();
  const deck = new THREE.Mesh(new THREE.PlaneGeometry(length, w).rotateX(-Math.PI / 2), flat(col, col)); deck.position.set(0, 0.02, z); g.add(deck);
  const dash = new THREE.InstancedMesh(new THREE.PlaneGeometry(3, 0.2).rotateX(-Math.PI / 2), flat('#f2efe6', '#f2efe6'), Math.floor(length / 8));
  const m4 = new THREE.Matrix4(); for (let i = 0; i < dash.count; i++) { m4.makeTranslation(-length / 2 + i * 8 + 4, 0.04, z); dash.setMatrixAt(i, m4); }
  dash.frustumCulled = false; g.add(dash);
  return setLayer(g, LAYER.MID);
}
