// Broken on purpose (REQ-TECH-33): the figure's position depends on how many times pose() has been called,
// so a frame drawn mid-run differs from the same frame drawn by a fresh page.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 3000);
  let calls = 0;                                            // the fault: state carried between frames
  function pose(t) {
    calls++;
    me.position.set(((calls % 9) - 4) * 0.25, 0, 0);
    cam.position.set(0, 1.6, 8); cam.lookAt(0, 1, 0);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
