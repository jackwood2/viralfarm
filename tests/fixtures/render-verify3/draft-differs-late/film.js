// Broken on purpose (REQ-TECH-39), Verifier phase 3. From 1 s on, a full-size render shows a big red box and
// a draft shows nothing there. Before 1 s the two agree. The draft check draws ONE frame per segment at full
// size, picked at random; when it falls before 1 s the draft passes and stands for a final it does not show.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const draft = (Number(new URLSearchParams(location.search).get('scale')) || 1) < 1;
  const thing = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(thing);
  const cam = E.camera(40);
  function pose(t) {
    thing.visible = !draft && t >= 1;
    thing.position.set(0, 1, 0);
    E.look(cam, E.V(0, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
