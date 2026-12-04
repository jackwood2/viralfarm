// The sample film: about 7 s, three shots, written for this repository to exercise the engine and its tests.
// "You jump, and you clear the whole building. Up past the roofs, faster every second. Then you land on a car."
//   hook  (0 to 2.45 s): you are already in the air on frame one, rising past a building's windows; the hook's text on screen
//   rise  (to 4.95 s):   the fast move: the camera swings round and over you as you climb, the city dropping away (motion blur)
//   land  (to the end):  a cut to the street; you drop onto a parked car, which flattens under you on "car"
// One readout (your height) runs through the rise. Every value is set from t in every frame.
export async function build(E) {
  const { THREE, LAYER, V, clamp, mix, seg, sm, easeOut, POSES } = E;
  const words = await E.loadWords(new URL('./words.json', import.meta.url));
  const T_RISE = 2.45, T_LAND = 4.95, TOUCH = words.at('car'), END = words.end + 0.6;

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 3000);
  const look = (p, q, fov) => { cam.position.copy(p); cam.up.set(0, 1, 0); cam.lookAt(q); cam.fov = fov; cam.updateProjectionMatrix(); };

  // ---------- the place: one street of buildings, a road, parked cars, a blue sky down to the horizon ----------
  scene.add(E.skyDome([[-1, '#cfe9f7'], [0, '#bfe4f8'], [0.15, '#7cc0ee'], [0.6, '#3f93e0'], [1, '#2f7fd6']]));
  scene.add(E.ground(3000, '#d8cfbd', '#c4bba8'));
  scene.add(E.road(1200, 10, 0));
  const rand = E.seeded(7), WALLS = ['#e8a87c', '#7fc9c0', '#f2d06b', '#c98bb9', '#8fb3e6', '#e27d60', '#f4efe2'];
  const list = [[0, -16, 14, 18, 12, '#e8a87c', 0]];                        // the building you clear, behind you on frame one
  for (let x = -150; x <= 150; x += 15) {
    if (x !== 0) list.push([x, -16, 12 + 2 * rand(), 10 + 30 * rand(), 12, WALLS[Math.floor(rand() * WALLS.length)], rand() < 0.2 ? 1 : 0]);
    list.push([x, 16, 12 + 2 * rand(), 10 + 25 * rand(), 12, WALLS[Math.floor(rand() * WALLS.length)], 0]);
  }
  for (let x = -300; x <= 300; x += 26) for (const z of [-48, 48, -90, 90]) list.push([x + 8 * rand(), z, 18, 30 + 90 * rand(), 18, WALLS[Math.floor(rand() * WALLS.length)], rand() < 0.5 ? 1 : 0]);
  scene.add(E.buildings(list, E.buildingMaterial({ fog: { col: '#cfe9f7', near: 250, far: 900 } })));
  const parked = [[-14, '#2a57b0'], [-7, '#f2f0e6'], [13, '#1f9a6a'], [20, '#f2d06b']].map(([x, c]) => { const k = E.car(c); k.position.set(x, 0, 3.5); scene.add(k); return k; });
  const hit = E.car('#e23b33'); hit.position.set(6, 0, 3.5); scene.add(hit); E.markThing(hit, 'the car');
  const ROOF = hit.userData.roof, ROOF_X = 6 - 0.28;                         // the middle of the cabin's roof

  // ---------- you ----------
  const me = E.figure(1.8); scene.add(E.setLayer(me, LAYER.MID)); E.markThing(me, 'you');
  // your feet's height while you rise: already 2 m up on frame one, and faster every second
  const rise = (t) => 2 + 11 * t + 1.5 * t * t;

  function pose(t) {
    for (const k of parked) k.visible = true;
    hit.scale.set(1, 1, 1);
    if (t < T_LAND) {
      const y = rise(t), p = V(0, y, -2);
      const pz = E.mixPose(POSES.leap, POSES.float, sm(t / 1.6));
      pz.sway = 6 * Math.sin(t * 3); pz.armL[0] += 10 * Math.sin(t * 5); pz.armR[0] += 10 * Math.sin(t * 5 + 1);
      me.visible = true; me.position.set(p.x, p.y, p.z); me.rotation.set(0, 0, 0); E.pose(me, pz);
      const c = V(0, y + 1.0, -2);
      if (t < T_RISE) {
        // 1. low and a little to the side, rising with you: the building's windows stream down behind you
        const k = t / T_RISE;
        look(V(mix(-5, -3.5, k), y + 0.2, mix(10.5, 9.5, k)), c, 40);
        return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0 };
      }
      // 2. the fast move: the camera swings round and over you as you climb, ending high, looking down at the street
      const k = sm((t - T_RISE) / (T_LAND - T_RISE - 0.15)), th = mix(-0.45, 2.3, k), ph = mix(-0.1, 0.95, k), R = mix(10.5, 12, k);
      look(c.clone().add(V(Math.sin(th) * Math.cos(ph) * R, Math.sin(ph) * R, Math.cos(th) * Math.cos(ph) * R)), c, 40);
      return { scene, camera: cam, mb: 6, shutter: 1 / 60, bgBlur: 0, fgBlur: 0 };
    }
    // 3. a cut to the street: you drop onto the car's roof on "car"; it flattens under you and you sink with it
    const a = t - TOUCH, squash = easeOut(clamp(a / 0.12)), roofNow = ROOF * (1 - 0.5 * squash);
    hit.scale.set(1 + 0.08 * squash, 1 - 0.5 * squash, 1 + 0.12 * squash);
    const feet = a < 0 ? ROOF + 4.9 * a * a : roofNow;
    const pz = a < 0 ? E.mixPose(POSES.float, POSES.flung, seg(t, T_LAND, TOUCH)) : E.mixPose(POSES.land, POSES.shrug, seg(a, 0.25, 0.7));
    E.standOn(me, V(ROOF_X, feet, 3.5), -0.5, pz);
    const ty = mix(feet + 1.0, 1.3, seg(t, T_LAND + 0.3, TOUCH));
    const u = (t - T_LAND) / (END - T_LAND);
    look(V(mix(-3.5, -2.8, u), 3.0, mix(17.5, 16.5, u)), V(ROOF_X, ty, 3.5), 42);
    return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0 };
  }

  // ---------- lettering ----------
  const YELLOW = new Set(['jump', 'building', 'roofs', 'faster', 'land', 'car']);
  function letter(t, L) {
    if (t < T_RISE) L.hook(['WHAT IF ONE JUMP', 'CLEARED A TOWER?'], 1 - seg(t, T_RISE - 0.25, T_RISE));
    else if (t < T_LAND) L.readout('HEIGHT', `${Math.round(rise(t))} M`, seg(t, T_RISE, T_RISE + 0.2) * (1 - seg(t, T_LAND - 0.25, T_LAND)));
    L.caption(t, words, { yellow: YELLOW });
  }

  return { end: END, shots: [[0, 'hook'], [T_RISE, 'rise'], [T_LAND, 'land']], pose, letter };
}
