// Render Verifier fixture: every pose keeps another 80 MB of numbers alive (a memory leak), until the page runs out.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  const kept = [];
  function pose(t) {
    if (t > 0) kept.push(new Array(1e7).fill(t + 0.5));
    E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 3, shots: [[0, 'one']], pose };
}
