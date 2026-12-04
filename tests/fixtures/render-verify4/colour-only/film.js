// Broken on purpose (Verifier phase 4, REQ-TECH-39). A big panel (800 x 1000 px of 1080 x 1920) is mid grey in a
// draft and bright orange at full size: rgb(128,128,128) and rgb(255,88,0) have the same brightness
// (0.299 r + 0.587 g + 0.114 b = 128). The draft comparison measures brightness only, so it sees nothing.
// Every frame depends only on its time at each scale.
export async function build(E) {
  const { THREE } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const full = (Number(new URLSearchParams(location.search).get('scale')) || 1) === 1;
  const cam = E.camera(40);
  function pose(t) { E.look(cam, E.V(0, 1.5 + 0.1 * t, 8), E.V(0, 1.5, 0), 40); return { scene, camera: cam, mb: 1 }; }
  function letter() {
    const g = document.getElementById('o').getContext('2d');
    g.fillStyle = full ? 'rgb(255,88,0)' : 'rgb(128,128,128)';
    g.fillRect(140, 460, 800, 1000);
  }
  return { end: 2, shots: [[0, 'one']], pose, letter };
}
