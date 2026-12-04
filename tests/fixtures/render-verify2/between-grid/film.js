// Verifier phase 2 fixture (REQ-TECH-33/34): history dependence that shows only between keyframe-grid points.
// Drawing any frame between 0.1 and 0.2 s (frames 3 to 6 at 30 fps) turns the box red for frames 20 to 25
// (0.66 to 0.84 s), which are neither on the 15-frame grid nor a chunk's tail, nor the last frame.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let seen = false;
  function pose(t) {
    if (t >= 0.1 && t <= 0.2) seen = true;
    const late = t >= 0.66 && t <= 0.84;
    blue.visible = !(late && seen); red.visible = late && seen;
    blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
