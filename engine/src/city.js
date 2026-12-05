// A city in the flat look: thousands of buildings in one instanced mesh whose windows, trim and shopfronts
// are drawn in the building's own shader (so they hold up from across the road and from a kilometre
// up), simple instanced street furniture, a car, a palm. All on the middle layer.
import * as THREE from 'three';
import { plain, two } from './mat.js';
import { LAYER, setLayer } from './post.js';
import { withEdges } from './world.js';
import { rnd } from './math.js';
import { need, isNum, isPos, isColour, show } from './check.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const KEYDIR = V(0.5, 0.45, -0.75).normalize();

// vSeedU, one building's seed for its lit windows, is `flat` (taken from one vertex, not interpolated): interpolated,
// it came out a hair different from pixel to pixel, and a float hash turned that into lit and unlit pixels scattered
// over a pane, a different scatter at every drawing size (found 2026-12-04: on an NVIDIA card a draft's windows
// differed from the full-size picture's by up to 195 of 255 over 60 x 60 px; in SwiftShader by up to 31).
// The hash is on whole numbers (GLSL ES 3.00 uint arithmetic, exact on every GPU and in software), not
// fract(sin(x) * 43758.5453), whose result depends on how precisely each renderer computes sin: with it the graphics
// card and SwiftShader lit different windows in every frame of the sample (F5 of
// docs/verification/sandbox-gpu-2026-12-04.md). Its inputs are whole numbers made exactly: the building's position
// (an attribute, the same bits everywhere) in sixteenths of a metre, and a window's cell number (floor of its place).
const HASH = `uint vfHash(uint x){ x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; x ^= x >> 16u; return x; }
  uint vfWhole(float v){ return uint(int(floor(v)) + 16777216); }`;
const IVS = `attribute float aKind; varying vec3 vP; varying vec3 vN; varying vec3 vS; varying vec3 vC; flat varying uint vSeedU; varying float vKind; varying vec3 vW; varying vec3 vNW;
  ${HASH}
  void main(){ vec3 sz = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz)); vS = sz; vP = position * sz;
    vN = normalize(mat3(instanceMatrix) * normal); vNW = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal); vC = instanceColor; vKind = aKind;
    vSeedU = vfHash(vfWhole(instanceMatrix[3].x * 16.0 + 0.5) * 0x9e3779b1u ^ vfHash(vfWhole(instanceMatrix[3].z * 16.0 + 0.5) + 0x632be5abu)); vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }`;

/**
 * The buildings' material. fog: { col, near, far } fades far buildings into the sky's colour.
 * uniforms.tint / tintAmt wash them with a colour; set them every frame if a film changes them.
 */
export function buildingMaterial({ fog = null } = {}) {
  return new THREE.ShaderMaterial({ uniforms: { fogCol: { value: new THREE.Color(fog ? fog.col : '#c9e6ef') }, fogNear: { value: fog ? fog.near : 1e9 }, fogFar: { value: fog ? fog.far : 2e9 }, keyDir: { value: KEYDIR }, tint: { value: new THREE.Color(1, 1, 1) }, tintAmt: { value: 0 } },
    vertexShader: IVS, fragmentShader: `uniform vec3 fogCol, keyDir, tint; uniform float fogNear, fogFar, tintAmt; varying vec3 vP; varying vec3 vN; varying vec3 vS; varying vec3 vC; flat varying uint vSeedU; varying float vKind; varying vec3 vW; varying vec3 vNW;
  ${HASH}
  // p is a cell's number (whole); the result in [0, 1), the same bits on every renderer
  float h2(vec2 p){ return float(vfHash(vfWhole(p.x) * 0x9e3779b1u ^ vfHash(vfWhole(p.y) ^ vSeedU)) >> 8u) * (1.0 / 16777216.0); }
  void main(){ vec3 n = normalize(vN), col; float kind = floor(vKind + 0.5);
    float litF = dot(normalize(vNW), keyDir) > 0.0 ? 1.0 : 0.74;
    if (n.y > 0.5) { vec2 p = vP.xz, hf = vS.xz * 0.5; float e = min(hf.x - abs(p.x), hf.y - abs(p.y)); vec3 roof = mix(vC, vec3(0.86, 0.85, 0.82), kind == 3.0 ? 0.1 : 0.62); col = mix(vC * 0.8, roof, step(0.7, e));
      if (kind == 3.0) col = vec3(0.45, 0.3, 0.24);
      vec2 c = floor(p / 4.5); float r = h2(c); vec2 f = fract(p / 4.5); float det = 1.0 - smoothstep(0.15, 0.5, max(fwidth(p.x), fwidth(p.y)) / 4.5);
      if (e > 2.0 && r > 0.82 && kind < 2.5) col = mix(col, vec3(0.7, 0.72, 0.78), det * step(0.2, f.x) * step(f.x, 0.8) * step(0.2, f.y) * step(f.y, 0.8)); }
    else if (n.y < -0.5) col = vC * 0.4;
    else { float u = abs(n.x) > 0.5 ? vP.z : vP.x, v = vP.y; vec3 wall = vC * litF, trim = vec3(1.0, 0.97, 0.9) * litF;
      float bay = kind == 2.0 ? 3.0 : kind == 3.0 ? 3.4 : 3.6, fh = kind == 3.0 ? 3.0 : 3.3; vec2 cell = vec2(u / bay + 0.5, v / fh), f = fract(cell), id = floor(cell);
      float up = step(1.0, cell.y) * step(v, vS.y - 1.4);
      float wx0 = kind == 2.0 ? 0.26 : 0.16, wy0 = kind == 2.0 ? 0.18 : 0.2;
      float frame = step(wx0 - 0.05, f.x) * step(f.x, 1.0 - wx0 + 0.05) * step(wy0, f.y) * step(f.y, 0.88) * up, pane = step(wx0, f.x) * step(f.x, 1.0 - wx0) * step(wy0 + 0.07, f.y) * step(f.y, 0.82) * up;
      float tower = kind == 1.0 ? 1.0 : 0.0;
      vec3 glass = h2(id) > 0.86 ? vec3(1.0, 0.93, 0.62) : mix(vec3(0.2, 0.3, 0.56) * (0.85 + 0.3 * litF), mix(wall, vec3(1.0), 0.35), tower);
      vec3 frameCol = kind == 2.0 ? mix(wall * 0.7, vec3(0.9, 0.85, 0.75) * litF, 0.6) : mix(trim, wall * 0.8, tower);
      col = mix(mix(wall, frameCol, frame), glass, pane);
      if (kind == 3.0 && v > fh * 2.0) col = wall;
      if (v < fh && kind < 1.5) { float s = step(0.1, f.x) * step(f.x, 0.9) * step(0.12, f.y) * step(f.y, 0.74); col = mix(wall * 0.62, vec3(0.7, 0.9, 0.96) * litF, s); if (f.y > 0.8) col = (h2(vec2(id.x, 7.0)) > 0.5 ? vec3(0.89, 0.23, 0.2) : vec3(0.12, 0.45, 0.32)) * litF; }
      if (v > vS.y - 1.4 && kind < 2.5) col = (kind == 2.0 ? wall * 1.12 : trim * 0.94);
      if (kind == 2.0 && fract(v / fh) < 0.06) col *= 0.86;
      // far away, where a window would be smaller than a pixel, fade to the wall's average so it does not shimmer
      float det = 1.0 - smoothstep(0.3, 0.75, max(fwidth(cell.x), fwidth(cell.y))); col = mix(mix(wall, mix(vec3(0.2, 0.3, 0.56), wall, tower), 0.16), col, det); }
    float d = distance(cameraPosition, vW); col = mix(col, fogCol, smoothstep(fogNear, fogFar, d));
    col = mix(col, tint * dot(col, vec3(0.33)) * 1.6, tintAmt);
    gl_FragColor = vec4(col, 1.0); }` });
}

/**
 * One instanced mesh of buildings. Each is [x, z, width, height, depth, colour, kind] standing on y = 0;
 * kind 0 masonry with punched windows and a shopfront, 1 glass tower, 2 old brick, 3 wooden house.
 * Returns the mesh; mesh.userData.height(i, h) changes one building's height (set it every frame if animated).
 */
export function buildings(list, mat = buildingMaterial()) {
  const sig = 'E.buildings([[x, z, width, height, depth, colour, kind], ...])';
  need(Array.isArray(list), sig, `give a list of buildings, not ${show(list)}`);
  list.forEach((b, i) => need(Array.isArray(b) && b.length >= 6 && isNum(b[0]) && isNum(b[1]) && isPos(b[2]) && isPos(b[3]) && isPos(b[4]) && isColour(b[5]) && (b[6] === undefined || [0, 1, 2, 3].includes(b[6])), sig,
    `building ${i} is ${show(b)}; each is [x, z of its centre on the ground, width along x, height, depth along z (metres above 0), colour, kind 0 to 3 (optional)]`));
  const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), n = Math.max(1, list.length);
  const kind = new Float32Array(n); list.forEach((b, i) => { kind[i] = b[6] || 0; });
  geo.setAttribute('aKind', new THREE.InstancedBufferAttribute(kind, 1));
  const m = new THREE.InstancedMesh(geo, mat, n); m.frustumCulled = false; const m4 = new THREE.Matrix4(), q0 = new THREE.Quaternion(), col = new THREE.Color();
  const put = (i, b, h = b[3]) => { m4.compose(V(b[0], 0, b[1]), q0, V(b[2], Math.max(0.01, h), b[4])); m.setMatrixAt(i, m4); m.setColorAt(i, col.set(b[5])); };
  list.forEach((b, i) => put(i, b)); if (!list.length) { m4.makeScale(0, 0, 0); m.setMatrixAt(0, m4); m.setColorAt(0, col.set('#000')); }
  m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true;
  m.userData.list = list; m.userData.height = (i, h) => { put(i, list[i], h); m.instanceMatrix.needsUpdate = true; };
  return setLayer(m, LAYER.MID);
}

/** Many simple things in two tones in one draw (posts, bins, trees): items are [x, y, z, sx, sy, sz, colour, yaw]. */
export function instPlain(geo, items) {
  const sig = 'E.instPlain(geometry, [[x, y, z, sx, sy, sz, colour, yaw], ...])';
  need(geo && geo.isBufferGeometry, sig, 'the first argument must be a three geometry, e.g. new E.THREE.BoxGeometry(1, 1, 1)');
  need(Array.isArray(items) && items.every((it) => Array.isArray(it) && it.length >= 7 && it.slice(0, 6).every(isNum) && isColour(it[6])), sig, 'each item is [x, y, z, scale x, scale y, scale z, colour, yaw in radians (optional)]');
  const mat = new THREE.ShaderMaterial({ uniforms: { keyDir: { value: KEYDIR } }, vertexShader: `varying vec3 vN; varying vec3 vC; void main(){ vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal); vC = instanceColor; gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform vec3 keyDir; varying vec3 vN; varying vec3 vC; void main(){ float d = dot(normalize(vN), keyDir); gl_FragColor = vec4(vC * (d > 0.0 ? 1.0 : 0.72), 1.0); }` });
  const m = new THREE.InstancedMesh(geo, mat, Math.max(1, items.length)); m.frustumCulled = false; const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), col = new THREE.Color();
  items.forEach(([x, y, z, sx, sy, sz, c, ry = 0], i) => { e.set(0, ry, 0); q.setFromEuler(e); m4.compose(V(x, y, z), q, V(sx, sy, sz)); m.setMatrixAt(i, m4); m.setColorAt(i, col.set(c)); });
  m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; return setLayer(m, LAYER.MID);
}

// ---------- a car ----------
const GLASS = '#27406e', TYRE = '#1a1830';
const at = (m, x, y, z) => { m.position.set(x, y, z); return m; };
const bx = (w, h, d, m) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
const dk = (c, k) => new THREE.Color(c).multiplyScalar(k).getStyle();
// a side profile (x along the length, y up) pushed out to a width
const prof = (pts, width, mat) => { const sh = new THREE.Shape(); sh.moveTo(pts[0][0], pts[0][1]); for (const p of pts.slice(1)) sh.lineTo(p[0], p[1]); const g = new THREE.ExtrudeGeometry(sh, { depth: width, bevelEnabled: false }); g.translate(0, 0, -width / 2); return new THREE.Mesh(g, mat); };
function wheel(r, w) { const g = new THREE.Group(), t = new THREE.Mesh(new THREE.CylinderGeometry(r, r, w, 20), plain(TYRE)); t.rotation.x = Math.PI / 2; g.add(t); for (const s of [-1, 1]) { const h = new THREE.Mesh(new THREE.CircleGeometry(r * 0.55, 16), plain('#d9dde8')); h.position.z = s * (w / 2 + 0.01); h.rotation.y = s > 0 ? 0 : Math.PI; g.add(h); } return g; }
const arch = (r, x, y, z, s) => { const a = new THREE.Mesh(new THREE.CircleGeometry(r, 18, 0, Math.PI), plain('#22213f')); a.position.set(x, y, z); a.rotation.y = s > 0 ? 0 : Math.PI; return a; };

/**
 * A car about 4.6 m long, facing +x, wheels on y = 0, roof at about 1.46 m (userData.roof). kind: 'saloon',
 * 'taxi' or 'pickup'. To flatten it (something lands on it), scale it in y about its wheels.
 */
export function car(col, kind = 'saloon') {
  need(isColour(col) && ['saloon', 'taxi', 'pickup'].includes(kind), "E.car(colour, kind)", `colour such as '#e23b33' and kind 'saloon', 'taxi' or 'pickup'; not ${show([col, kind])}`);
  const g = new THREE.Group(), m = two(col, 0.74), W_ = 1.84, pick = kind === 'pickup', taxi = kind === 'taxi', L2 = pick ? 2.7 : taxi ? 2.6 : 2.3;
  g.add(prof([[-L2, 0.32], [L2, 0.32], [L2, 0.72], [L2 - 0.22, 0.9], [0.95, 0.99], [-L2 + 0.7, 1.0], [-L2 + 0.05, 0.95], [-L2, 0.7]], W_, m));
  const cab = pick ? [[1.0, 0.98], [0.5, 1.62], [-0.55, 1.62], [-0.7, 0.98]] : taxi ? [[1.05, 0.98], [0.55, 1.52], [-1.05, 1.52], [-1.5, 0.98]] : [[1.0, 0.98], [0.3, 1.46], [-0.85, 1.46], [-1.55, 0.98]];
  g.add(prof(cab, W_ - 0.34, m));
  for (const s of [-1, 1]) {
    const inset = cab.map(([x, y]) => [x * 0.93 + (x > 0 ? -0.05 : 0.05), 0.98 + (y - 0.98) * 0.84 + 0.05]); const gp = prof(inset, 0.02, plain(GLASS)); gp.position.z = s * ((W_ - 0.34) / 2 + 0.012); g.add(gp);
    for (const wx of [L2 - 0.75, -L2 + 0.8]) { g.add(arch(0.44, wx, 0.42, s * (W_ / 2 + 0.012), s)); const wh = wheel(0.34, 0.24); wh.position.set(wx, 0.34, s * (W_ / 2 - 0.1)); g.add(wh); }
    g.add(at(bx(0.05, 0.14, 0.34, plain('#fff6d6')), L2 + 0.005, 0.72, s * 0.62), at(bx(0.05, 0.13, 0.36, plain('#e23b33')), -L2 - 0.005, 0.8, s * 0.6));
  }
  const front = cab[0], back = cab[cab.length - 1];
  for (const [a, b] of [[front, cab[1]], [cab[2], back]]) { const len = Math.hypot(a[0] - b[0], a[1] - b[1]), scr = bx(len * 0.86, 0.02, W_ - 0.6, plain(GLASS)); scr.position.set((a[0] + b[0]) / 2 + (a[0] > 0 ? 0.03 : -0.03), (a[1] + b[1]) / 2 + 0.02, 0); scr.rotation.z = Math.atan2(b[1] - a[1], b[0] - a[0]); g.add(scr); }
  if (taxi) g.add(at(bx(0.5, 0.16, 0.26, plain('#fff6d6')), -0.25, 1.6, 0));
  if (pick) { for (const s of [-1, 1]) g.add(at(bx(1.85, 0.42, 0.07, m), -1.7, 1.18, s * (W_ / 2 - 0.04))); g.add(at(bx(0.07, 0.42, W_, m), -L2 + 0.04, 1.18, 0), at(bx(1.8, 0.03, W_ - 0.1, plain(dk(col, 0.55))), -1.7, 1.0, 0)); }
  g.add(at(bx(0.08, 0.14, W_ - 0.2, plain('#d9dde8')), L2 + 0.03, 0.44, 0), at(bx(0.08, 0.14, W_ - 0.2, plain('#d9dde8')), -L2 - 0.03, 0.44, 0));
  g.userData.roof = cab[1][1];
  return setLayer(withEdges(g, 0.03), LAYER.MID);
}

/** A palm about h metres tall: a curved ringed trunk and a crown of drooping fronds. seed varies its lean and fronds. */
export function palm(h = 9, seed = 1) {
  need(isPos(h) && isNum(seed), 'E.palm(height, seed)', `height in metres above 0 and a seed number, not ${show([h, seed])}`);
  const g = new THREE.Group(), trunkM = two('#b49a78', 0.72), ringM = plain('#8f7a5e'), lean = (rnd(seed) - 0.5) * 0.3, bend = 0.06 + 0.06 * rnd(seed * 2);
  const pts = []; for (let i = 0; i <= 10; i++) { const k = i / 10; pts.push(V(Math.sin(lean) * h * k + bend * h * k * k, h * k, 0)); }
  const curve = new THREE.CatmullRomCurve3(pts); g.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 24, 0.2, 10, false), trunkM));
  for (let i = 1; i < 18; i++) { const p = curve.getPoint(i / 18); g.add(at(new THREE.Mesh(new THREE.CylinderGeometry(0.215, 0.215, 0.05, 10), ringM), p.x, p.y, p.z)); }
  const crown = curve.getPoint(1), frM = two('#3f9a4f', 0.72), frL = two('#5bb862', 0.75);
  for (let i = 0; i < 9; i++) {
    const a = i / 9 * Math.PI * 2 + rnd(seed + i) * 0.3, len = 3.2 + rnd(seed * 5 + i) * 1.2, droop = 0.55 + rnd(i * 3 + seed) * 0.5;
    const f = new THREE.Group(); f.position.copy(crown); f.rotation.set(0, a, 0);
    for (let k = 0; k < 6; k++) { const u = (k + 0.5) / 6, x = len * u, y = Math.sin(u * Math.PI * 0.85) * 0.6 - droop * u * u * len * 0.45; const leaf = bx(len / 6 + 0.1, 0.05, 0.9 * (1 - u * 0.7), k % 2 ? frM : frL); leaf.position.set(x, y, 0); leaf.rotation.z = Math.atan2(Math.cos(u * Math.PI * 0.85) * 0.6 * 0.85 * Math.PI / len - droop * 2 * u * 0.45, 1) * 0.9; f.add(leaf); }
    g.add(f);
  }
  g.userData.top = crown.y;
  return setLayer(withEdges(g, 0.03), LAYER.MID);
}
