// Render Verifier fixture: from t = 0.2 s, the page navigates to another film the engine serves.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#f7c9cf'], [1, '#d62f7f']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  let gone = false;
  function pose(t) {
    if (t >= 0.2 && !gone) { gone = true; location.href = '/engine/index.html?film=' + encodeURIComponent('/engine/films/sample/film.js'); }
    E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
