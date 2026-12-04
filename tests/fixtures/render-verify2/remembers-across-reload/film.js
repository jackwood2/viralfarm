// Verifier phase 2 fixture (REQ-TECH-33): history dependence the time check cannot see, because the film keeps
// its history in sessionStorage, which survives the page reload the check uses as a "fresh browser". From the
// sixth frame a page has drawn, the box is red; a really fresh browser draws any frame's first drawing blue.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let drawn = 0;
  try { drawn = Number(sessionStorage.getItem('drawn') || 0); } catch { /* none */ }
  function pose(t) {
    drawn++; try { sessionStorage.setItem('drawn', String(drawn)); } catch { /* none */ }
    const r = drawn > 6;
    blue.visible = !r; red.visible = r; blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
