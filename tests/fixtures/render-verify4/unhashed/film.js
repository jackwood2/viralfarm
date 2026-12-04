// Verifier phase 4 (REQ-TECH-57): a film that loads files the film hash leaves out. look.tmp and
// node_modules/look.js are in the film's own folder, so the fence lets the page load them; worker/render.mjs
// filmHash skips names ending .tmp, .mp4, .wav, .mp4.json and folders named node_modules, .git, *.frames,
// *.parts, *.join. Their contents decide the sky's colour.
import { SKY } from './node_modules/look.js';
export async function build(E) {
  const { THREE } = E;
  const tint = (await (await fetch(new URL('./look.tmp', import.meta.url))).text()).trim();
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, tint], [1, SKY]]));
  const cam = E.camera(40);
  function pose(t) { E.look(cam, E.V(0, 1.5 + 0.1 * t, 8), E.V(0, 1.5, 0), 40); return { scene, camera: cam, mb: 1 }; }
  return { end: 1, shots: [[0, 'one']], pose };
}
