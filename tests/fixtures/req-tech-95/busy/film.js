// REQ-TECH-95 fixture: a deliberately busy film, the worst case for the final's size. A wall of small tiles filling the
// frame, each a new random colour on every frame (seeded by the frame through E.rnd, so a frame depends only on t),
// swept fast across the frame by the camera, with no blur. Every frame is new detail everywhere: at the segments'
// constant quantiser it takes far more than the cap's bitrate.
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  const cam = E.camera(40);
  const COLS = 80, ROWS = 70, SIZE = 0.2;
  const wall = new THREE.InstancedMesh(new THREE.PlaneGeometry(SIZE, SIZE), new THREE.MeshBasicMaterial({ color: 0xffffff }), COLS * ROWS);
  const at = new THREE.Matrix4();
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    at.makeTranslation((c - COLS / 2 + 0.5) * SIZE, (r - ROWS / 2 + 0.5) * SIZE, 0);
    wall.setMatrixAt(r * COLS + c, at);
  }
  wall.frustumCulled = false;
  scene.add(E.setLayer(wall, LAYER.MID));
  const colour = new THREE.Color();
  return {
    end: 3,
    shots: [[0, 'wall']],
    pose(t) {
      const f = Math.round(t * 30);
      for (let i = 0; i < COLS * ROWS; i++) {
        colour.setRGB(E.rnd(i * 7 + f * 100003), E.rnd(i * 7 + f * 100003 + 1), E.rnd(i * 7 + f * 100003 + 2));
        wall.setColorAt(i, colour);
      }
      wall.instanceColor.needsUpdate = true;
      // a fast sweep: the camera swings a metre and a half each way, twice a second
      const x = Math.sin(t * 4) * 1.5;
      E.look(cam, E.V(x, 0, 18), E.V(x, 0, 0), 40);
      return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0, midBlur: 0 };
    },
  };
}
