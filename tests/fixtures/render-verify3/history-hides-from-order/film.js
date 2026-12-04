// Broken on purpose (REQ-TECH-33/34), Verifier phase 3. The film reads the drawing scale the page is given
// (the `scale` in its own address) and keeps no history at the order pass's low resolution (below 0.25). At any larger
// scale, frame 16 is red if the page drew frame 14 before it. So:
//   - drawn in one piece, frame 16 is red (14 came first); a fresh page draws it blue;
//   - drawn as chunks starting on the grid (15 ...), frame 16 is blue (14 was in the chunk before);
//   - the order pass, forwards and backwards, sees only blue.
// The one-piece render and the joined chunks differ at frame 16, and only a random check of frame 16 catches it.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  const lowRes = (Number(new URLSearchParams(location.search).get('scale')) || 1) < 0.25;
  const drawn = new Set();
  function pose(t) {
    const n = Math.round(t * 30);
    const hit = !lowRes && n === 16 && drawn.has(14);
    drawn.add(n);
    blue.visible = !hit; red.visible = hit;
    blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
