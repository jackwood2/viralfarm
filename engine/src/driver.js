// The driver: loads a film module, then draws any frame on request. See engine/README.md for the contract.
//
// The page is opened as /engine/index.html?film=/engine/films/<name>/film.js. The film module exports
//   async function build(E) -> { end, shots: [[t0, name], ...], pose(t), letter(t, L) }
// where pose(t) sets every object for time t and returns { scene, camera, ...options } and letter draws
// the lettering. The page then exposes:
//   window.renderAt({ t, noDraw })  draws the frame at t seconds (or, with noDraw, only poses it) and
//                                   returns { t, shot, drawn, things, letters, offLayer }
//   window.ready = true             once the first frame is drawn; window.engineError holds a message instead if anything failed
//   window.filmEnd, window.shotTimes, window.things (the last frame's), window.engineRenderer (the GPU string)
import * as THREE from 'three';
import * as M from './math.js';
import { KEY, flat, two, edge, plain, glow } from './mat.js';
import { makeFigure, figure, pose, mixPose, POSES, runPose, walkPose, standOn } from './figure.js';
import { makePost, LAYER, setLayer, GRADE } from './post.js';
import { makeLetters, resetCanvas, INK, YEL, SANS } from './letters.js';
import { loadWords, makeWords } from './words.js';
import { box, ball, cyl, placed, withEdges, canvasTex, skyDome, ground, road } from './world.js';
import { buildings, buildingMaterial, instPlain, car, palm } from './city.js';
import { makeThings, project, SAFE, MIN_SIZE, PERSON_SIZE } from './things.js';
import { checkFilm, checkPose, need, isPos, isNum } from './check.js';

const W = 1080, H = 1920, FPS = 30;
// The drawing scale (?scale=, 0 < S <= 1): the canvas, the finishing pass and the lettering are drawn at this
// share of 1080 x 1920. Everything a film sees (E.W, E.H, the things' boxes, SAFE, the lettering's
// coordinates) stays in 1080 x 1920 units, so the picture's composition does not change with it.
const S = Number(new URLSearchParams(location.search).get('scale') || 1);
const PW = Math.round((W * S) / 2) * 2, PH = Math.round((H * S) / 2) * 2;

function fail(e) {
  const msg = String((e && (e.stack || e.message)) || e);
  if (!window.engineError) { window.engineError = msg; console.error('[engine] ' + msg); }
}
window.addEventListener('error', (ev) => fail(ev.error || ev.message));
window.addEventListener('unhandledrejection', (ev) => fail(ev.reason));

async function start() {
  THREE.ColorManagement.enabled = false;
  need(isNum(S) && S > 0 && S <= 1, 'the page', `?scale= must be a number above 0 and at most 1, not ${S}`);
  const canvas = document.getElementById('c'), oc = document.getElementById('o'), o = oc.getContext('2d');
  // the page (the window: innerWidth, innerHeight, devicePixelRatio) stays 1080 x 1920 at every scale, so a film
  // reading the page's size sees the same numbers; the stage and the canvases are laid out at the drawing size
  // PW x PH in its top-left corner (what lib/pipeline/probe.ts checks), and a frame is that rectangle of the screen
  const stage = document.getElementById('stage');
  stage.style.width = `${PW}px`; stage.style.height = `${PH}px`;
  for (const c of [canvas, oc]) { c.width = PW; c.height = PH; c.style.width = `${PW}px`; c.style.height = `${PH}px`; }
  // a lost WebGL context draws nothing, silently: from then on the page refuses to draw (renderAt throws), so the
  // render fails saying why instead of delivering blank frames (found 2026-12-04: two Chromes at once on an NVIDIA
  // card under ANGLE on Vulkan)
  let lost = null;
  canvas.addEventListener('webglcontextlost', () => { lost = 'the page\'s WebGL context was lost (the graphics driver or browser dropped it); nothing can be drawn in this page'; console.error(`[engine] ${lost}`); });
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(PW, PH, false); renderer.outputColorSpace = THREE.LinearSRGBColorSpace; renderer.autoClear = false;
  { const gl = renderer.getContext(), ext = gl.getExtension('WEBGL_debug_renderer_info'); window.engineRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); }
  const post = makePost(renderer, W, H, PW, PH), things = makeThings(W, H), L = makeLetters(o, W, H, S);

  // motion blur: the frame is the average of n pictures spread over the shutter
  const rtSub = new THREE.WebGLRenderTarget(PW, PH, { type: THREE.HalfFloatType }), rtAcc = new THREE.WebGLRenderTarget(PW, PH, { type: THREE.HalfFloatType });
  const qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), qScene = new THREE.Scene(), quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); qScene.add(quad);
  const vsQ = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const accM = new THREE.ShaderMaterial({ uniforms: { t: { value: null }, w: { value: 1 } }, vertexShader: vsQ, fragmentShader: 'uniform sampler2D t; uniform float w; varying vec2 vUv; void main(){ gl_FragColor = vec4(texture2D(t, vUv).rgb * w, 1.0); }', blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, transparent: true });
  const copyM = new THREE.ShaderMaterial({ uniforms: { t: { value: null } }, vertexShader: vsQ, fragmentShader: 'uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = vec4(texture2D(t, vUv).rgb, 1.0); }', depthTest: false, depthWrite: false });

  // a camera for the tall frame, and the one call that places and aims it (set it in every pose(t))
  const camera = (fov = 40, near = 0.1, far = 5000) => { need(isPos(fov) && fov < 170, 'E.camera(fov, near, far)', `fov is the vertical field of view in degrees (e.g. 40), not ${fov}`); return new THREE.PerspectiveCamera(fov, W / H, near, far); };
  const look = (cam, from, to, fov = cam && cam.fov) => {
    need(cam && cam.isPerspectiveCamera, 'E.look(camera, from, to, fov)', 'camera must come from E.camera()');
    need(from && from.isVector3 && to && to.isVector3, 'E.look(camera, from, to, fov)', 'from and to must be E.V(x, y, z) points: where the camera stands and the point it aims at');
    need(isPos(fov) && fov < 170, 'E.look(camera, from, to, fov)', `fov must be degrees, not ${fov}`);
    cam.position.copy(from); cam.up.set(0, 1, 0); cam.lookAt(to); cam.fov = fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(); return cam; };

  const E = {
    THREE, W, H, FPS, LAYER, MIN_SIZE, PERSON_SIZE, camera, look, setLayer, GRADE, KEY, SAFE, ...M,
    flat, two, edge, plain, glow,
    makeFigure, figure, pose, mixPose, POSES, runPose, walkPose, standOn,
    box, ball, cyl, placed, withEdges, canvasTex, skyDome, ground, road,
    buildings, buildingMaterial, instPlain, car, palm,
    loadWords, makeWords, markThing: (obj, name) => things.mark(obj, name), project: (p, cam) => project(p, cam, W, H),
    INK, YEL, SANS,
  };

  const filmUrl = new URLSearchParams(location.search).get('film');
  if (!filmUrl) throw new Error('no film: open /engine/index.html?film=/engine/films/<name>/film.js');
  const mod = await import(filmUrl);
  if (typeof mod.build !== 'function') throw new Error(`${filmUrl} must export async function build(E)`);
  const F = await mod.build(E);
  checkFilm(F, filmUrl);
  const shots = F.shots.map(([t0, name]) => [t0, name]);
  // which shots start with a cut (the default) and which the camera moves into without one
  const shotKinds = Object.fromEntries(F.shots.map(([, name, kind]) => [name, kind || 'cut']));
  await document.fonts.ready;

  const shotAt = (t) => { let s = shots[0]; for (const x of shots) if (t >= x[0]) s = x; return s[1]; };
  const poseAt = (t) => {
    const r = F.pose(t);
    checkPose(r, t);
    r.camera.updateMatrixWorld();
    r.scene.traverse((ob) => { if (ob.userData.follow) ob.userData.follow(r.camera); });
    r.scene.updateMatrixWorld(true);
    return r;
  };
  // every drawn thing must be on one of the engine's layers, or it is silently never drawn
  const offLayer = (scene) => { const out = []; scene.traverse((ob) => { if ((ob.isMesh || ob.isPoints || ob.isLine || ob.isSprite) && ob.visible && !(ob.layers.mask & 0b11110)) out.push(ob.name || ob.type); }); return out; };

  window.renderAt = ({ t = 0, noDraw = false } = {}) => {
    need(isNum(t), 'renderAt', `needs { t: seconds }, not t = ${t}`);
    if (lost) throw new Error(lost);
    let r = poseAt(t);
    if (!noDraw) {
      resetCanvas(o); o.setTransform(S, 0, 0, S, 0, 0); L.boxes.length = 0;
      const n = Math.max(1, Math.round(r.mb || 1)), shutter = r.shutter ?? 1 / 60, seed = Math.floor(t * FPS) * 0.37;
      if (n === 1) post.render(r.scene, r.camera, { ...r, seed }, null);
      else {
        renderer.setRenderTarget(rtAcc); renderer.setClearColor(0x000000, 1); renderer.clear();
        for (let i = 0; i < n; i++) {
          const rr = poseAt(t + (i / (n - 1) - 0.5) * shutter); post.render(rr.scene, rr.camera, { ...rr, seed }, rtSub);
          accM.uniforms.t.value = rtSub.texture; accM.uniforms.w.value = 1 / n; quad.material = accM; renderer.setRenderTarget(rtAcc); renderer.render(qScene, qCam);
        }
        copyM.uniforms.t.value = rtAcc.texture; quad.material = copyM; renderer.setRenderTarget(null); renderer.render(qScene, qCam);
        r = poseAt(t);
      }
      if (F.letter) F.letter(t, L);
    }
    const seen = things.measure(r.scene, r.camera);
    window.things = seen;
    return { t, shot: shotAt(t), drawn: !noDraw, things: seen, letters: noDraw ? [] : L.boxes.map((b) => ({ ...b })), offLayer: offLayer(r.scene), ...(r.info || {}) };
  };
  window.filmEnd = F.end; window.shotTimes = shots; window.shotKinds = shotKinds;
  Object.defineProperty(window, 'engineScale', { value: S, writable: false, configurable: false });
  window.renderAt({ t: 0 });
  window.ready = true;
}

try { await start(); } catch (e) { fail(e); }
