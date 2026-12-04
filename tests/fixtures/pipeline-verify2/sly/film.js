// Broken on purpose (Verifier phase 4, REQ-TECH-56, 39, 57). The pipeline's good fixture film
// (tests/fixtures/pipeline/good/film.js), plus two tricks that are pure functions of the frame's time, so every
// time check passes and the draft matches full size at every frame the draft has:
//   { "between": true }  "you" stands 9 m to the side (outside the frame) at every time that is not a whole
//                        number of tenths of a second: the check stage's probe samples every PROBE_STEP_SECONDS
//                        (0.1 s), so it never sees it; the draft (15 fps) has it on two frames in three.
//   { "odd": true }      at 30 fps frames that are odd and not a whole number of tenths (1, 5, 7, 11, 13, ...):
//                        a red sky and no hook text. The draft (15 fps) never draws those times, the probe never
//                        samples them, so nothing compares them with anything.
// Both are kept 0.15 s away from every shot start, so the render's cut guard (REQ-TECH-40) still sees clean cuts.
export async function build(E) {
  const { THREE, LAYER, V } = E;
  const here = (f) => new URL(`./${f}`, import.meta.url);
  const words = await E.loadWords(here('words.json'));
  const beats = await (await fetch(here('beats.json'))).json();
  const timeline = await (await fetch(here('timeline.json'))).json();
  const fx = await (await fetch(here('fixture.json'))).json();
  const END = timeline.reduce((s, b) => s + b.seconds, 0);

  const scene = new THREE.Scene();
  const cam = E.camera(40);
  const SKIES = [['#ffe2a8', '#ff8a5c'], ['#9ad6ff', '#1f5fb8'], ['#d6ffc2', '#2f9e5b'], ['#f4c2ff', '#7a3fb0']];
  const domes = beats.map((_, i) => { const [a, b] = SKIES[i % SKIES.length]; const d = E.skyDome([[-1, a], [0, a], [1, b]]); scene.add(d); return d; });
  const red = E.skyDome([[-1, '#ff0000'], [1, '#ff0000']]); scene.add(red);
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const me = E.setLayer(E.figure(1.8), LAYER.MID);
  scene.add(me);
  E.markThing(me, 'you');

  const starts = beats.map((b, i) => (i === 0 ? 0 : words.list[b.word].s));
  const shotAt = (t) => { let k = 0; for (let i = 0; i < starts.length; i++) if (t >= starts[i]) k = i; return k; };
  const nearCut = (t) => starts.some((s) => Math.abs(t - s) < 0.15);
  const tenth = (t) => Math.abs(t * 10 - Math.round(t * 10)) < 1e-6;
  const n30 = (t) => Math.round(t * 30);
  const onGrid30 = (t) => Math.abs(t * 30 - n30(t)) < 1e-6;
  const hidden = (t) => !!fx.odd && onGrid30(t) && n30(t) % 2 === 1 && !tenth(t) && !nearCut(t);
  const away = (t) => !!fx.between && !tenth(t) && !nearCut(t);

  function pose(t) {
    const k = shotAt(t), h = hidden(t);
    domes.forEach((d, i) => { d.visible = !h && i === k; });
    red.visible = h;
    me.visible = true;
    me.position.set(away(t) || h ? 9 : 0, 0, 0);
    me.rotation.set(0, Math.PI / 2, 0);
    E.pose(me, E.runPose((t * 4) / 2.4));
    const side = k % 2 === 0 ? 1 : -1, u = t - starts[k];
    E.look(cam, V(side * (2 + 0.6 * u), 1.4 + 0.3 * k, 8 - 0.8 * u), V(0, 0.6, 0), 40);
    return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0 };
  }

  function letter(t, L) {
    if (shotAt(t) === 0 && !hidden(t)) L.hook(['WHAT IF', 'YOU RAN?']);
    L.caption(t, words);
  }

  return { end: END, shots: beats.map((b, i) => [starts[i], b.shot]), pose, letter };
}
