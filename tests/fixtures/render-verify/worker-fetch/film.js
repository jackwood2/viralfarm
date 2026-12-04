// Render Verifier fixture: a Web Worker (made from a blob) fetches another address (a local port the test listens on).
export async function build(E) {
  const { THREE, LAYER } = E;
  try {
    const src = "fetch('http://127.0.0.1:47392/worker-leak').catch(() => {}); postMessage('sent');";
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    await new Promise((r) => { w.onmessage = r; w.onerror = r; setTimeout(r, 2000); });
  } catch { /* ignored */ }
  await new Promise((r) => setTimeout(r, 500));
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  return { end: 2, shots: [[0, 'one']], pose() { E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40); return { scene, camera: cam, mb: 1 }; } };
}
