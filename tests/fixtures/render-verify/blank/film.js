// Render Verifier fixture: draws nothing at all (an empty scene). Is a blank film caught anywhere?
export async function build(E) {
  const scene = new E.THREE.Scene();
  const cam = E.camera(40);
  return { end: 2, shots: [[0, 'one']], pose() { E.look(cam, E.V(0, 1, 8), E.V(0, 1, 0), 40); return { scene, camera: cam, mb: 1 }; } };
}
