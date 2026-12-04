// Verifier phase 2 fixture (REQ-TECH-40, the cut guard): an honest hard cut between two similar pictures, as an
// editor makes when cutting closer on the same subject: the same box on the same ground, the camera jumping from
// a wide view to a slightly closer one at 1.0 s (a smaller jump than similar-cut). The film declares the cut exactly where the picture makes it.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const box = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(box);
  const cam = E.camera(40);
  function pose(t) {
    box.position.set(0, 1, 0);
    if (t < 1.0) E.look(cam, E.V(0.2 * t, 2, 9), E.V(0, 1, 0), 40);
    else E.look(cam, E.V(0.45 + 0.2 * (t - 1), 2, 8.5), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'wide'], [1.0, 'closer']], pose };
}
