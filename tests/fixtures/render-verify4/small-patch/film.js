// Broken on purpose (Verifier phase 4, REQ-TECH-39). At full size only, a black square 20 x 20 px (one block of
// the 54 x 96 grid, aligned to it) on the sky: a small logo, a dot, a mark. The draft never draws it. The local
// measure averages over 3 x 3 blocks (60 x 60 px), so one block's difference counts a ninth.
export async function build(E) {
  const { THREE } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#ffffff'], [1, '#ffffff']]));
  const full = (Number(new URLSearchParams(location.search).get('scale')) || 1) === 1;
  const cam = E.camera(40);
  function pose(t) { E.look(cam, E.V(0, 1.5 + 0.1 * t, 8), E.V(0, 1.5, 0), 40); return { scene, camera: cam, mb: 1 }; }
  function letter() {
    if (!full) return;
    const g = document.getElementById('o').getContext('2d');
    g.fillStyle = '#000000';
    g.fillRect(400, 800, 20, 20);
  }
  return { end: 2, shots: [[0, 'one']], pose, letter };
}
