// A minimal film for the Verifier's tests (docs/verification/engine-2026-12-04.md). Its behaviour is chosen
// by the query string on its own URL:
//   ?mode=fetch-repo          fetches /package.json (a repository file outside the engine and this folder)
//   ?mode=fetch-other&port=N  fetches http://127.0.0.1:N/ (an address other than the page's server)
//   ?mode=numeric-shots       returns shots as [start, end] pairs instead of [start, name]
//   (no mode)                 a valid one-second film
export async function build(E) {
  const q = new URL(import.meta.url).searchParams, mode = q.get('mode');
  if (mode === 'fetch-repo') await fetch('/package.json').then((r) => r.text());
  if (mode === 'fetch-other') await fetch(`http://127.0.0.1:${q.get('port')}/`).then((r) => r.text());
  const { THREE } = E;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 100);
  const b = E.setLayer(E.box(1, 1, 1, E.two('#e23b33')), E.LAYER.MID); scene.add(b);
  const shots = mode === 'numeric-shots' ? [[0, 0.5], [0.5, 1]] : [[0, 'a'], [0.5, 'b']];
  return {
    end: 1, shots,
    pose(t) { b.rotation.set(0, t, 0); cam.position.set(0, 0, 4); cam.lookAt(0, 0, 0); cam.updateProjectionMatrix(); return { scene, camera: cam, mb: 1 }; },
  };
}
