// Building blocks for places: the sky, the ground, simple shapes with a dark edge, canvas textures.
// Units are metres, +y up.
import * as THREE from 'three';
import { flat, edge } from './mat.js';
import { LAYER, setLayer } from './post.js';

export const box = (w, h, d, mat) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
export const ball = (r, mat, ws = 28, hs = 20) => new THREE.Mesh(new THREE.SphereGeometry(r, ws, hs), mat);
export const cyl = (r0, r1, h, mat, n = 16) => new THREE.Mesh(new THREE.CylinderGeometry(r0, r1, h, n), mat);
export const placed = (m, x, y, z) => { m.position.set(x, y, z); return m; };

/**
 * Gives every mesh in a group a dark edge (a child drawn slightly fatter, back faces only), skipping flat
 * planes and anything marked userData.noEdge. w is in the mesh's own units. Edges move with their mesh.
 */
export function withEdges(grp, w = 0.02) {
  const ms = []; grp.traverse((m) => { if (m.isMesh && !m.isInstancedMesh && !m.userData.noEdge && !m.userData.isEdge && m.geometry.type !== 'PlaneGeometry') ms.push(m); });
  const ink = edge(w);
  for (const m of ms) { const e = new THREE.Mesh(m.geometry, ink); e.userData.isEdge = true; m.add(e); }
  return grp;
}

/** A texture painted once with a 2D canvas: paint(ctx, w, h). Painting it again each frame is allowed if it repaints all of it. */
export function canvasTex(w, h, paint) {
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
  const n = stops.length;
  const m = new THREE.Mesh(new THREE.SphereGeometry(radius, 48, 24), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false,
    uniforms: { cols: { value: stops.map((s) => new THREE.Color(s[1])) }, ks: { value: stops.map((s) => s[0]) } },
    vertexShader: 'varying vec3 vD; void main(){ vD = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
    fragmentShader: `uniform vec3 cols[${n}]; uniform float ks[${n}]; varying vec3 vD; void main(){ float y = normalize(vD).y; vec3 c = cols[0]; for (int i = 1; i < ${n}; i++) c = mix(c, cols[i], smoothstep(ks[i - 1], ks[i], y)); gl_FragColor = vec4(c, 1.0); }` }));
  m.renderOrder = -10; m.frustumCulled = false; setLayer(m, LAYER.BG);
  m.userData.follow = (cam) => m.position.copy(cam.position);
  return m;
}

/** Flat ground of `size` metres square at y = 0, on the middle layer. */
export function ground(size = 2000, lit = '#a9b2bc', shade = '#8f98a3') {
  const g = new THREE.Mesh(new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2), flat(lit, shade));
  return setLayer(g, LAYER.MID);
}

/** A straight road along x, width w, centred at z, with dashed centre marks; lies 2 cm above the ground so it never flickers through it. */
export function road(length = 600, w = 10, z = 0, col = '#4a4f5c') {
  const g = new THREE.Group();
  const deck = new THREE.Mesh(new THREE.PlaneGeometry(length, w).rotateX(-Math.PI / 2), flat(col, col)); deck.position.set(0, 0.02, z); g.add(deck);
  const dash = new THREE.InstancedMesh(new THREE.PlaneGeometry(3, 0.2).rotateX(-Math.PI / 2), flat('#f2efe6', '#f2efe6'), Math.floor(length / 8));
  const m4 = new THREE.Matrix4(); for (let i = 0; i < dash.count; i++) { m4.makeTranslation(-length / 2 + i * 8 + 4, 0.04, z); dash.setMatrixAt(i, m4); }
  dash.frustumCulled = false; g.add(dash);
  return setLayer(g, LAYER.MID);
}
