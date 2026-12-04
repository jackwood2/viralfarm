// Broken on purpose (REQ-TECH-33), Verifier phase 3. Frame 16 (t = 0.533 s at 30 fps) is red if the page has
// drawn frame 14 or frame 18 before it, blue otherwise. The dependence is symmetric in order: drawn forwards
// (14 comes first) and backwards (18 comes first) the frame is red both times, so the low-resolution order
// pass sees no difference. Only a fresh page drawing frame 16 (blue) shows it: the grid frames (0, 15, 30,
// 45), the tail and the sampled last frame never include 16, so only the two random frames can catch it.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  const drawn = new Set();                                  // the fault: which frames this page has drawn
  function pose(t) {
    const n = Math.round(t * 30);
    const hit = n === 16 && (drawn.has(14) || drawn.has(18));
    drawn.add(n);
    blue.visible = !hit; red.visible = hit;
    blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
