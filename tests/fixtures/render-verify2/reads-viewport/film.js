// Verifier phase 2 fixture (REQ-TECH-39): a film that lays out by the page's width (as code written for a web
// page often does). At full size it shows a red box; drawn as a draft (a smaller page) it shows a blue sphere.
// Nothing in it is history-dependent: each frame depends only on its time, at each scale.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const big = window.innerWidth >= 1000;
  const thing = big ? E.box(2, 2, 2, E.two('#e23b33')) : E.ball(1.2, E.two('#2a57b0'));
  scene.add(E.setLayer(thing, LAYER.MID));
  const cam = E.camera(40);
  function pose(t) {
    thing.position.set(0, 1.2, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
