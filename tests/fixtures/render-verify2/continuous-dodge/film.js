// Verifier phase 2 fixture (REQ-TECH-40): the cut-late film (its picture cuts at 1.3 s) with its second shot
// declared at 1.0 s and marked `continuous`, which switches the picture check off for that shot.
export async function build(E) {
  const CUT = 1.3;
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const a = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(a);
  const b = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(b);
  const cam = E.camera(40);
  function pose(t) {
    const second = t >= CUT;
    a.visible = !second; b.visible = second; a.position.set(0, 1, 0); b.position.set(0, 1, 0);
    if (second) E.look(cam, E.V(5, 6, 6), E.V(0, 1, 0), 40); else E.look(cam, E.V(0, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one'], [1.0, 'two', 'continuous']], pose };
}
