// Where named things are on screen. A film marks the things its words talk about (markThing(obj, 'the car'));
// after every frame (drawn or not) the driver reports, for each marked thing in the scene and visible,
// the share of its points inside the frame, its on-screen box and whether that box is inside the safe area.
// A check stage uses this to ask "is the thing being talked about on screen, whole, and clear of the lettering?"
import * as THREE from 'three';

// Where a subject must stay while lettering shows (pixels of 1080 x 1920): below the hook and readout
// band at the top (to y 345), above the caption band (from y 1340) and the bottom fifth, clear of the
// platforms' like/comment/share buttons on the right and a 5% margin on the left.
export const SAFE = { x0: 90, y0: 360, x1: 950, y1: 1330 };
// The smallest a named thing may be on screen and still count as shown: its box at least this many pixels
// on its longer side (about a sixteenth of the frame's height).
export const MIN_SIZE = 120;
// A person (a figure from E.figure) must be at least this big on its longer side: an eighth of the frame's
// height. When the shot is about the person alone, frame them bigger, about a fifth (380 px); that is advice
// in GUIDE.md, not checked.
export const PERSON_SIZE = 240;

export function makeThings(W, H) {
  const list = [];
  const inScene = (o, scene) => { while (o) { if (o === scene) return true; if (!o.visible) return false; o = o.parent; } return false; };
  const v = new THREE.Vector3();
  return {
    /** Marks obj (a mesh or group) under a name. */
    mark(obj, name) { if (!(obj && obj.isObject3D) || typeof name !== 'string' || !name) throw new Error(`E.markThing(object, name): object must be a mesh or group and name a text such as 'the car', not ${obj && obj.type}, ${JSON.stringify(name)}`); obj.userData.thing = name; if (!list.includes(obj)) list.push(obj); return obj; },
    /**
     * [{ name, frac, box: [x0, y0, x1, y1] | null, size, safe, big, ok }] for every marked thing in `scene` and visible.
     * frac: share of its points inside the frame; size: its box's longer side in pixels; safe: the box is inside
     * SAFE; min: the size it must reach (PERSON_SIZE for a figure, MIN_SIZE for anything else); big: size >= min;
     * ok: shown properly (frac >= 0.9, safe and big).
     */
    measure(scene, camera) {
      const out = [];
      for (const ob of list) {
        if (!inScene(ob, scene)) continue;
        // up to 600 of its vertices, chosen once per part from the geometry (never from the pose), moved with the part each frame
        if (!ob.userData.samples) {
          const parts = []; let total = 0;
          ob.traverse((m) => { if (m.isMesh && !m.isInstancedMesh && !m.userData.isEdge && m.geometry.attributes.position) { parts.push(m); total += m.geometry.attributes.position.count; } });
          const step = Math.max(1, Math.ceil(total / 600));
          ob.userData.samples = parts.map((m) => { const pa = m.geometry.attributes.position, pts = []; for (let k = 0; k < pa.count; k += step) pts.push(new THREE.Vector3().fromBufferAttribute(pa, k)); return { m, pts }; });
        }
        let n = 0, inside = 0; const bx = [1e9, 1e9, -1e9, -1e9];
        for (const { m, pts } of ob.userData.samples) {
          if (!inScene(m, scene)) continue;
          for (const p of pts) {
            v.copy(p).applyMatrix4(m.matrixWorld).applyMatrix4(camera.matrixWorldInverse); n++;
            if (v.z > -camera.near) continue;
            v.applyMatrix4(camera.projectionMatrix);
            if (v.x > -1 && v.x < 1 && v.y > -1 && v.y < 1) { inside++; const sx = (v.x * 0.5 + 0.5) * W, sy = (-v.y * 0.5 + 0.5) * H; bx[0] = Math.min(bx[0], sx); bx[1] = Math.min(bx[1], sy); bx[2] = Math.max(bx[2], sx); bx[3] = Math.max(bx[3], sy); }
          }
        }
        if (!n) continue;
        const box = inside ? bx.map(Math.round) : null, frac = +(inside / n).toFixed(2), size = box ? Math.max(box[2] - box[0], box[3] - box[1]) : 0;
        let person = false; ob.traverse((m) => { if (m.userData.isFigure) person = true; });
        const min = person ? PERSON_SIZE : MIN_SIZE;
        const safe = !!box && box[0] >= SAFE.x0 && box[1] >= SAFE.y0 && box[2] <= SAFE.x1 && box[3] <= SAFE.y1, big = size >= min;
        out.push({ name: ob.userData.thing, frac, box, size, min, safe, big, ok: frac >= 0.9 && safe && big });
      }
      return out;
    },
  };
}

/** A world point's place on screen: [x, y, depth] with depth > 1 behind the camera. */
export function project(p, camera, W = 1080, H = 1920) { const q = p.clone().project(camera); return [(q.x * 0.5 + 0.5) * W, (-q.y * 0.5 + 0.5) * H, q.z]; }
