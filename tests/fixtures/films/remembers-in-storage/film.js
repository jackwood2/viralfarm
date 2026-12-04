// Broken on purpose (REQ-TECH-33): counts the frames it has drawn in sessionStorage, which outlives a reload of
// the same tab, and turns red from the sixth. A page in a new browser context starts with nothing stored (and the
// engine refuses storage to films in any case), so the check sees the difference.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  let drawn = 0;
  try { drawn = Number(sessionStorage.getItem('drawn') || 0); } catch { /* refused */ }
  function pose(t) {
    drawn++; try { sessionStorage.setItem('drawn', String(drawn)); } catch { /* refused */ }
    const r = drawn > 6;
    blue.visible = !r; red.visible = r; blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
