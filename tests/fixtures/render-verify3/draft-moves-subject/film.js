// Broken on purpose (REQ-TECH-39), Verifier phase 3. The film's subject (a small red box) stands in the middle
// of the frame in a draft (drawing scale below 1) and at the top-left corner, outside the safe area, at full
// size. Every frame depends only on its time at each scale. The check stage inspects the draft, which is fine;
// the final is not. The draft-against-final comparison is a mean over the whole frame, so a small subject moved
// changes it little.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const draft = (Number(new URLSearchParams(location.search).get('scale')) || 1) < 1;
  const thing = E.setLayer(E.box(0.35, 0.35, 0.35, E.two('#e23b33')), LAYER.MID); scene.add(thing);
  const cam = E.camera(40);
  function pose(t) {
    if (draft) thing.position.set(0, 1, 0); else thing.position.set(-2.1, 3.3, 0);
    E.look(cam, E.V(0, 1.5, 8), E.V(0, 1.5, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
