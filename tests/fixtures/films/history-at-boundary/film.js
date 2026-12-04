// Broken on purpose (REQ-TECH-33/34): drawing any frame between 0.3 and 0.5 s turns the box red for frames
// from 1.0 to 1.2 s afterwards. Only those frames depend on what was drawn before, and frame 30 (1.0 s) is
// a keyframe-grid frame where a chunk could start: rendered in one piece the box is red there; a chunk
// starting there draws it blue.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let seen = false;                                         // the fault: state carried between frames
  function pose(t) {
    if (t >= 0.3 && t <= 0.5) seen = true;
    const late = t >= 1.0 && t <= 1.2;
    blue.visible = !(late && seen); red.visible = late && seen;
    blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
