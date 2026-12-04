// Broken on purpose (REQ-TECH-37): from t = 0.2 s, pose(t) loops forever, so the frame is never captured.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 3000);
  function pose(t) {
    if (t >= 0.2) { console.error(`fixture: stuck at t=${t.toFixed(3)}`); for (;;) { /* never returns */ } }
    cam.position.set(0, 1.6, 8); cam.lookAt(0, 1, 0);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
