// Broken on purpose (Verifier phase 4, REQ-TECH-33). Frame 16 (at 30 fps) is red if the page drew frame 15 just
// before it, else blue: a dependence on the frame one before. It also draws red whenever the frame drawn just
// before it was a LATER frame, which is what the order pass does (each class of frames TIME_CHECK_STRIDE apart,
// latest first). So the run (15 then 16: red) and the order pass (20 then 16: red) agree; only a page that draws
// frame 16 first (a fresh draw) shows blue, and of those only a random frame can be 16.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let prev = null;
  function pose(t) {
    const n = Math.round(t * 30);
    const history = prev !== null && (prev === n - 1 || prev > n);
    const hit = n === 16 && history;
    blue.visible = !hit; red.visible = hit;
    blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(0, 1.5 + 0.02 * n, 8), E.V(0, 1.2, 0), 40);
    prev = n;
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 1, shots: [[0, 'one']], pose };
}
