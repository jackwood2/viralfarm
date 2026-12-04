// A test film for the engine's contract (tests/engine-contract.spec.ts), not a short. Its motion is known
// exactly so a test can check that the frame drawn for t shows the scene at t, to a single frame:
//   a red ball of radius 0.3 m at x = -1.6 + 3.2 t / 3 (metres), y = 0, z = 0, seen from (0, 0, 10) aiming
//   at the origin, vertical field of view 40 degrees, so its centre is at
//   screen x = 540 + 540 x / (10 tan 20° x 1080 / 1920), y = 960.
// Shot "slide" (0 to 1.5 s): the engine's default grade, no blur, a caption and a readout.
// Shot "graded" (1.5 s to the end): a grade override (washed-out colour, a tint), motion blur, a tag:
// state a frame in the first shot must never inherit.
export async function build(E) {
  const { THREE, V } = E;
  const words = await E.loadWords(new URL('./words.json', import.meta.url));
  const END = 3, CUT = 1.5;
  const scene = new THREE.Scene(), cam = E.camera(40, 0.1, 100);
  scene.add(E.skyDome([[-1, '#1b4f8a'], [0, '#2f7fd6'], [1, '#7cc0ee']]));
  const ball = E.setLayer(E.ball(0.3, E.plain('#ff1010')), E.LAYER.MID); scene.add(ball); E.markThing(ball, 'the ball');
  const ballX = (t) => -1.6 + 3.2 * t / END;
  return {
    end: END,
    shots: [[0, 'slide'], [CUT, 'graded']],
    pose(t) {
      ball.position.set(ballX(t), 0, 0);
      E.look(cam, V(0, 0, 10), V(0, 0, 0), 40);
      if (t < CUT) return { scene, camera: cam, mb: 1, bgBlur: 0, fgBlur: 0, info: { ballX: ballX(t) } };
      return { scene, camera: cam, mb: 4, shutter: 1 / 30, bgBlur: 6, fgBlur: 0, grade: { sat: 0.3, tintAmt: 0.35, dim: 0.85, gAmt: 0.3, gLo: '#3b2c46', gHi: '#ffe6bf' }, info: { ballX: ballX(t) } };
    },
    letter(t, L) {
      if (t < CUT) L.readout('BALL', `${ballX(t).toFixed(2)} M`);
      else { const p = E.project(ball.position, cam); L.tag('THE BALL', p[0], p[1] - 90, 120, -160); }
      L.caption(t, words, { yellow: new Set(['ball', 'Fade.']) });
    },
  };
}
