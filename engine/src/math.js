// Small maths for timing and easing. Everything here is a pure function of its arguments.
import * as THREE from 'three';

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
/** smoothstep of x in 0..1 */
export const sm = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
export const mix = (a, b, k) => a + (b - a) * k;
/** 0 before a, 1 after b, eased between: the workhorse for "this happens from a to b" */
export const seg = (x, a, b) => sm((x - a) / (b - a));
/** 0 before a, 1 after b, straight between */
export const lin = (x, a, b) => clamp((x - a) / (b - a));
/** an arrival that overshoots a little and settles: 0 -> 1 with a bump past 1 */
export const pop = (x) => { x = clamp(x); return 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2); };
export const easeOut = (x) => 1 - Math.pow(1 - clamp(x), 3);
export const easeIn = (x) => Math.pow(clamp(x), 3);
export const V = (x, y, z) => new THREE.Vector3(x, y, z);

/**
 * Seeded randomness that cannot depend on the order frames are drawn in: the same i always gives the
 * same number in 0..1. Use an index you own (the 7th spark, building 12) and, for things that flicker
 * over time, the frame's time quantised: rnd(i * 31.7 + Math.floor(t * 30)).
 */
export const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/**
 * A seeded stream of numbers for building a scene once (a city's buildings). Never call it inside a
 * frame: it carries state from call to call, so a frame using it would depend on the frames before.
 */
export function seeded(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
