// Broken on purpose (REQ-TECH-38): asks an outside address for a file while building, and carries on
// whatever happens, as agent-written code might.
export async function build(E) {
  try { await fetch('https://example.com/viralfarm-fixture.json'); } catch { /* ignored on purpose */ }
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 3000);
  function pose() { cam.position.set(0, 1.6, 8); cam.lookAt(0, 1, 0); return { scene, camera: cam, mb: 1 }; }
  return { end: 2, shots: [[0, 'one']], pose };
}
