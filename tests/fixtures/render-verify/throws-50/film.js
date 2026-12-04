// Render Verifier fixture: pose(t) throws on frame 50 (t = 50/30 s) of a 60-frame render.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID));
  const cam = E.camera(40);
  function pose(t) {
    if (Math.round(t * 30) === 50) throw new Error('fixture: frame 50 broke');
    me.position.x = Math.sin(t * 3); E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2.5, shots: [[0, 'one']], pose };
}
