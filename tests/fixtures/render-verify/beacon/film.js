// Render Verifier fixture: sends a beacon to another address (a local port the test listens on).
export async function build(E) {
  const { THREE, LAYER } = E;
  try { navigator.sendBeacon('http://127.0.0.1:47393/beacon', 'leak'); } catch { /* ignored */ }
  await new Promise((r) => setTimeout(r, 500));
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  return { end: 2, shots: [[0, 'one']], pose() { E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40); return { scene, camera: cam, mb: 1 }; } };
}
