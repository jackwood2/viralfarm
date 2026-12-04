// Broken on purpose (REQ-TECH-39): reads the width of the page's drawing canvas (its backing resolution, the one
// number that changes with the drawing scale) and shows a red box at full size and a blue ball in a draft. Every
// frame depends only on its time at each scale; only the draft-against-final comparison can catch it.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const big = document.querySelector('canvas').width >= 1000;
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
