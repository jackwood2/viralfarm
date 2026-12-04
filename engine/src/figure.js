// The stick figure: white capsules and a ball head under named joints, each part with a thin dark edge so
// it holds on a pale sky or a bright street. Built in head widths (H): 5 H tall, hips at 2.45 H.
// It faces +z; turn it with rotation.y. figure(height) scales it to metres.
import * as THREE from 'three';
import { flat, edge, plain } from './mat.js';
import { need, isNum, isPos, show } from './check.js';

const INK = '#0b0a10';

/** A figure 5 units tall. lit/shade: its two tones (off-white by default; never pure white, so lettering and glows stay brighter). */
export function makeFigure({ lit = '#f6f3ec', shade = '#b7c4e6' } = {}) {
  const g = new THREE.Group();
  const body = flat(lit, shade, 0.55), ink = edge(0.035), eyeMat = plain(INK);
  const part = (geo, mat) => { const grp = new THREE.Group(); grp.add(new THREE.Mesh(geo, mat)); grp.add(new THREE.Mesh(geo, ink)); return grp; };
  // a limb hangs down from its joint: the capsule's top hemisphere is centred on the joint
  const limb = (len, r) => { const geo = new THREE.CapsuleGeometry(r, len, 6, 14); geo.translate(0, -len / 2, 0); return part(geo, body); };
  const J = {};
  J.root = new THREE.Group(); J.root.position.y = 2.45; g.add(J.root);
  J.waist = new THREE.Group(); J.root.add(J.waist);
  const torso = new THREE.CapsuleGeometry(0.15, 1.6, 6, 14); torso.translate(0, 0.8, 0); J.waist.add(part(torso, body));
  J.neck = new THREE.Group(); J.neck.position.y = 1.6; J.waist.add(J.neck);
  J.head = part(new THREE.SphereGeometry(0.5, 32, 24), body); J.head.position.y = 0.45; J.neck.add(J.head);
  J.eyes = new THREE.Group(); J.head.add(J.eyes);
  for (const sx of [-1, 1]) { const e = new THREE.Mesh(new THREE.SphereGeometry(0.065, 12, 8), eyeMat); e.position.set(0.17 * sx, 0.06, 0.47); e.scale.z = 0.4; J.eyes.add(e); }
  for (const [side, sx] of [['L', -1], ['R', 1]]) {
    const sh = new THREE.Group(); sh.position.set(0.3 * sx, 1.5, 0); J.waist.add(sh); J['sh' + side] = sh; sh.add(limb(0.85, 0.12));
    const el = new THREE.Group(); el.position.y = -0.85; sh.add(el); J['el' + side] = el; el.add(limb(0.85, 0.12));
    const hip = new THREE.Group(); hip.position.set(0.18 * sx, 0, 0); J.root.add(hip); J['hip' + side] = hip; hip.add(limb(1.2, 0.13));
    const kn = new THREE.Group(); kn.position.y = -1.2; hip.add(kn); J['kn' + side] = kn; kn.add(limb(1.25, 0.13));
    const foot = limb(0.26, 0.13); foot.position.y = -1.25; foot.rotation.x = -Math.PI / 2; kn.add(foot);
  }
  g.userData.J = J; g.userData.body = body; g.userData.isFigure = true;   // things.js holds a person to PERSON_SIZE
  return g;
}

/** A figure `height` metres tall. */
export function figure(height = 1.8, opts) { need(isPos(height), 'E.figure(height)', `height in metres above 0, not ${show(height)}`); const f = makeFigure(opts); f.scale.setScalar(height / 5); return f; }

// A pose is a few angles in degrees. lean: forward bend at the waist; tilt: head to the side; head: nod
// (negative looks up); turn: head turn; sway: waist to the side; drop: hips lowered (in H).
// Limbs are [fwd, out, bend]: fwd swings the limb towards the figure's front, out away from the body, bend the elbow or knee.
export const POSES = {
  stand: { lean: 0, tilt: 3, head: 0, armL: [6, 14, 12], armR: [-6, 17, 16], legL: [2, 5, 0], legR: [-3, 4, 4] },
  startled: { lean: -8, tilt: -6, head: -14, armL: [20, 72, 55], armR: [-10, 84, 40], legL: [16, 12, 34], legR: [-6, 16, 30], drop: 0.2 },
  lookUp: { lean: -10, tilt: 4, head: -38, armL: [10, 30, 30], armR: [30, 40, 70], legL: [8, 8, 10], legR: [-10, 8, 14] },
  crouch: { lean: 34, tilt: 0, head: -30, armL: [-50, 20, 30], armR: [-56, 24, 26], legL: [70, 10, 110], legR: [62, 12, 104], drop: 1.0 },
  leap: { lean: -6, tilt: 2, head: -18, armL: [150, 22, 8], armR: [164, 26, 4], legL: [-12, 6, 26], legR: [-30, 8, 50] },
  float: { lean: -14, tilt: 6, head: -16, armL: [30, 60, 30], armR: [16, 74, 36], legL: [24, 14, 40], legR: [2, 16, 26] },
  flung: { lean: -24, tilt: 14, head: -24, armL: [40, 110, 20], armR: [-20, 120, 14], legL: [30, 30, 30], legR: [-30, 34, 44] },
  land: { lean: 22, tilt: 0, head: -10, armL: [-20, 60, 40], armR: [-26, 66, 36], legL: [56, 14, 92], legR: [50, 16, 88], drop: 0.75 },
  pleased: { lean: -4, tilt: 6, head: 6, armL: [10, 36, 30], armR: [0, 40, 34], legL: [3, 6, 2], legR: [-3, 6, 4] },
  shrug: { lean: -2, tilt: 10, head: -4, armL: [0, 44, 100], armR: [0, 48, 104], legL: [2, 6, 0], legR: [-3, 6, 4] },
  reach: { lean: 14, tilt: -4, head: 6, armL: [0, 14, 12], armR: [84, 30, 8], legL: [16, 6, 10], legR: [-14, 6, 8] },
  recoil: { lean: -16, tilt: 8, head: -8, armL: [-10, 40, 40], armR: [30, 60, 110], legL: [-10, 8, 6], legR: [14, 10, 20] },
};

const D = Math.PI / 180;
/** Sets every joint from a pose. Call it every frame for every figure on screen. */
const LIMB = (v) => Array.isArray(v) && v.length === 3 && v.every(isNum);
export function pose(fig, p) {
  const sig = 'E.pose(figure, pose)';
  need(fig && fig.userData && fig.userData.J, sig, 'the first argument must come from E.figure()');
  need(p && typeof p === 'object', sig, `the pose must be an object such as E.POSES.stand, not ${show(p)}`);
  for (const k of ['armL', 'armR', 'legL', 'legR']) need(LIMB(p[k]), sig, `${k} must be [forward, out, bend] in degrees, not ${show(p[k])} (start from an E.POSES entry)`);
  for (const k of ['lean', 'tilt', 'head', 'turn', 'sway', 'drop']) need(p[k] === undefined || isNum(p[k]), sig, `${k} must be a number, not ${show(p[k])}`);
  const J = fig.userData.J;
  J.root.position.y = 2.45 - (p.drop || 0);
  J.waist.rotation.set((p.lean || 0) * D, 0, (p.sway || 0) * D);
  J.neck.rotation.set((p.head || 0) * D, (p.turn || 0) * D, (p.tilt || 0) * D);
  const arm = (side, sx, [fwd, out, bend]) => { J['sh' + side].rotation.set(-fwd * D, 0, sx * out * D); J['el' + side].rotation.set(-bend * D, 0, 0); };
  const leg = (side, sx, [fwd, out, bend]) => { J['hip' + side].rotation.set(-fwd * D, 0, sx * out * D); J['kn' + side].rotation.set(bend * D, 0, 0); };
  arm('L', -1, p.armL); arm('R', 1, p.armR); leg('L', -1, p.legL); leg('R', 1, p.legR);
}

/** Blends two poses: k = 0 gives a, 1 gives b. */
export function mixPose(a, b, k) {
  const m = (x, y) => x + (y - x) * k, out = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[key] ?? 0, y = b[key] ?? 0;
    out[key] = Array.isArray(x) || Array.isArray(y) ? (Array.isArray(x) ? x : [0, 0, 0]).map((v, i) => m(v, (Array.isArray(y) ? y : [0, 0, 0])[i])) : m(x, y);
  }
  return out;
}

/** A sprint. ph = distance covered / length of two strides, so the feet keep pace with the ground. */
export function runPose(ph, { lean = 18, arms = 1, high = 1 } = {}) {
  const a = ph * Math.PI * 2, s = Math.sin(a), s2 = Math.sin(a + Math.PI);
  const knee = (x) => 20 + 85 * high * Math.max(0, Math.cos(x - 0.5)), hip = (x) => 8 + 48 * Math.sin(x);
  return { lean, tilt: 0, head: -lean * 0.7, armL: [-50 * s * arms, 12, 80 + 10 * s], armR: [-50 * s2 * arms, 12, 80 + 10 * s2], legL: [hip(a), 4, knee(a)], legR: [hip(a + Math.PI), 4, knee(a + Math.PI)], drop: 0.08 + 0.12 * Math.abs(Math.cos(a)) };
}

// The walk: four keys a step (contact, down, passing, up), the passing knee bent; each key is
// [near leg [thigh, knee], far leg, hip drop, near arm [shoulder, elbow], far arm]. After "up" the next
// step's contact follows with near and far exchanged.
const WALK = [[[26, 2], [-24, 14], 0.04, [-18, 22], [20, 26]], [[16, 22], [-28, 34], 0.09, [-12, 24], [14, 28]], [[2, 6], [10, 64], 0.02, [0, 24], [2, 26]], [[-12, 4], [30, 44], 0, [12, 26], [-10, 24]]];
/** A walk. ph = distance walked / length of two steps. */
export function walkPose(ph, { lean = 4, head = 0, arms = 1, step = 1, knee = 1 } = {}) {
  const u = ((ph % 1) + 1) % 1, second = u >= 0.5, v = (u % 0.5) * 8, i = Math.floor(v), f = v - i, k = f * f * (3 - 2 * f);
  const A = WALK[i], B = WALK[(i + 1) % 4], sw = i === 3, l2 = (a, b) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  const nL = l2(A[0], sw ? B[1] : B[0]), fL = l2(A[1], sw ? B[0] : B[1]), nA = l2(A[3], sw ? B[4] : B[3]), fA = l2(A[4], sw ? B[3] : B[4]), drop = A[2] + (B[2] - A[2]) * k;
  const [L, R] = second ? [fL, nL] : [nL, fL], [AL, AR] = second ? [fA, nA] : [nA, fA];
  return { lean, tilt: 0, head, drop, armL: [AL[0] * arms, 9, AL[1]], armR: [AR[0] * arms, 9, AR[1]], legL: [L[0] * step, 4, L[1] * knee], legR: [R[0] * step, 4, R[1] * knee] };
}

const _box = new THREE.Box3();
/**
 * Poses a figure and stands it with its lowest point on p.y, at p.x, p.z, facing `yaw` (0 faces +z).
 * Use it for feet on a floor, a roof or a car: contact is solved, not guessed.
 */
export function standOn(fig, p, yaw, pz) {
  need(p && p.isVector3 && isNum(yaw), 'E.standOn(figure, point, yaw, pose)', `point must be E.V(x, y, z) (y: the surface's height) and yaw a number in radians, not ${show(p)}, ${show(yaw)}`);
  fig.visible = true; fig.position.set(0, 0, 0); fig.rotation.set(0, yaw, 0); pose(fig, pz); fig.updateMatrixWorld(true);
  _box.setFromObject(fig); fig.position.set(p.x, p.y - _box.min.y, p.z); fig.updateMatrixWorld(true); return fig;
}
