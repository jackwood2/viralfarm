// Render Verifier fixture: history dependence in a few frames only. Drawing any frame between 0.3 and 0.5 s
// turns the figure red for frames from 1.0 to 1.2 s afterwards. Only those frames depend on what was drawn before.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const box = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(box);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let seen = false;
  function pose(t) {
    if (t >= 0.3 && t <= 0.5) seen = true;
    const late = t >= 1.0 && t <= 1.2;
    box.visible = !(late && seen); red.visible = late && seen;
    box.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
