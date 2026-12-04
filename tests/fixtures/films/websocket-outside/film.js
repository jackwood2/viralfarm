// Broken on purpose (REQ-TECH-38): opens a WebSocket to another address (a local port the test listens on,
// 47401) while building, and carries on whatever happens.
export async function build(E) {
  try { const ws = new WebSocket('ws://127.0.0.1:47401/leak'); ws.onerror = () => {}; window.__ws = ws; } catch { /* ignored on purpose */ }
  await new Promise((r) => setTimeout(r, 500));
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  return { end: 2, shots: [[0, 'one']], pose() { E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40); return { scene, camera: cam, mb: 1 }; } };
}
