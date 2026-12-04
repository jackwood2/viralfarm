// Pipeline fixture (lib/pipeline, REQ-TECH-56 to 60): a tiny film written for the pipeline's tests, not a short.
// One shot per timeline beat, each with its own sky (so every beat starts with a real cut), the figure "you"
// running in the middle of the safe area, a camera that always moves, the hook's text on the first shot and a
// caption throughout. It reads, from its own folder: the voice's word timings (words.json), the beats the
// pipeline wrote (beats.json: the shot of each beat and the index of its first word), the timeline
// (timeline.json), whose total length is the film's length, and fixture.json: {} for a good film, or one
// planted defect for the check stage's tests (the page refuses a missing file, so it is always written):
//   { "hook": false }          no hook text on the first beat
//   { "subjectX": 9 }          "you" stands 9 m to the side: outside the safe area (or out of frame)
//   { "endShift": -1 }         the film is a second shorter than the timeline
//   { "freezeFrom": 0.4 }      from this time on, every frame is the frame at this time (a frozen picture)
//   { "awayBetween": true }    "you" stands 9 m to the side at every time that is not a whole number of tenths of
//                              a second: on two draft frames in three, and at none of the times a 0.1 s probe used
//   { "awayOdd": true }        "you" stands 9 m to the side on odd 30 fps frames (kept 0.15 s from every cut, so the
//                              cut guard still sees clean cuts): frames a 15 fps draft never has
//   { "shrinkAt": 0.5 }        drawn at this scale (the page's address says it), the canvases are laid out at half
//                              their width: the picture does not fill the captured frame (at that size only)
export async function build(E) {
  const { THREE, LAYER, V } = E;
  const here = (f) => new URL(`./${f}`, import.meta.url);
  const words = await E.loadWords(here('words.json'));
  const beats = await (await fetch(here('beats.json'))).json();
  const timeline = await (await fetch(here('timeline.json'))).json();
  const fx = await (await fetch(here('fixture.json'))).json();
  const END = timeline.reduce((s, b) => s + b.seconds, 0) + (fx.endShift ?? 0);
  const scale = Number(new URLSearchParams(location.search).get('scale')) || 1;
  const shrink = () => { if (fx.shrinkAt === scale) for (const id of ['c', 'o']) document.getElementById(id).style.width = `${Math.round(540 * scale)}px`; };

  const scene = new THREE.Scene();
  const cam = E.camera(40);
  const SKIES = [['#ffe2a8', '#ff8a5c'], ['#9ad6ff', '#1f5fb8'], ['#d6ffc2', '#2f9e5b'], ['#f4c2ff', '#7a3fb0']];
  const domes = beats.map((_, i) => { const [a, b] = SKIES[i % SKIES.length]; const d = E.skyDome([[-1, a], [0, a], [1, b]]); scene.add(d); return d; });
  scene.add(E.ground(400, '#d8cfbd', '#c4bba8'));
  const me = E.setLayer(E.figure(1.8), LAYER.MID);
  scene.add(me);
  E.markThing(me, 'you');

  const starts = beats.map((b, i) => (i === 0 ? 0 : words.list[b.word].s));
  const shotAt = (t) => { let k = 0; for (let i = 0; i < starts.length; i++) if (t >= starts[i]) k = i; return k; };
  const frozen = (t) => (fx.freezeFrom !== undefined && t > fx.freezeFrom ? fx.freezeFrom : t);

  function pose(t0) {
    shrink();
    const t = frozen(t0), k = shotAt(t);
    domes.forEach((d, i) => { d.visible = i === k; });
    me.visible = true;
    const tenth = Math.abs(t0 * 10 - Math.round(t0 * 10)) < 1e-6;
    const n30 = Math.round(t0 * 30), odd = !!fx.awayOdd && Math.abs(t0 * 30 - n30) < 1e-6 && n30 % 2 === 1 && !starts.some((s) => Math.abs(t0 - s) < 0.15);
    me.position.set((fx.awayBetween && !tenth) || odd ? 9 : fx.subjectX ?? 0, 0, 0);
    me.rotation.set(0, Math.PI / 2, 0);
    E.pose(me, E.runPose((t * 4) / 2.4));
    // a different angle per shot, the camera always drifting
    const side = k % 2 === 0 ? 1 : -1, u = t - starts[shotAt(t)];
    E.look(cam, V(side * (2 + 0.6 * u), 1.4 + 0.3 * k, 8 - 0.8 * u), V(0, 0.6, 0), 40);
    return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0 };
  }

  function letter(t, L) {
    if (shotAt(frozen(t)) === 0 && fx.hook !== false) L.hook(['WHAT IF', 'YOU RAN?']);
    L.caption(frozen(t), words);
  }

  return { end: END, shots: beats.map((b, i) => [starts[i], b.shot]), pose, letter };
}
