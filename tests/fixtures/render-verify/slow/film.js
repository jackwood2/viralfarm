// Render Verifier fixture: every drawn frame takes about 700 ms of work (a frame near a short limit).
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  function pose(t) {
    const until = performance.now() + 700; while (performance.now() < until) { /* busy */ }
    me.position.x = Math.sin(t * 3); E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
