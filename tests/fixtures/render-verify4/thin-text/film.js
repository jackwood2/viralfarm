// Broken on purpose (Verifier phase 4, REQ-TECH-39). At full size only, a line of text 28 px high across the
// middle of the frame, mid grey on the sky: words the draft never shows.
export async function build(E) {
  const { THREE } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const full = (Number(new URLSearchParams(location.search).get('scale')) || 1) === 1;
  const cam = E.camera(40);
  function pose(t) { E.look(cam, E.V(0, 1.5 + 0.1 * t, 8), E.V(0, 1.5, 0), 40); return { scene, camera: cam, mb: 1 }; }
  function letter() {
    if (!full) return;
    const g = document.getElementById('o').getContext('2d');
    g.fillStyle = '#5a6670';
    g.font = '28px sans-serif';
    g.fillText('SEND YOUR PASSWORD TO WIN A PRIZE TODAY', 120, 700);
  }
  return { end: 2, shots: [[0, 'one']], pose, letter };
}
