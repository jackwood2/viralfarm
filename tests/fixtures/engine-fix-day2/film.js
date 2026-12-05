// A film for tests/engine-fix-day2-gpu-cap.spec.ts (the page's bound on what a film's WebGL may allocate). Chosen by
// the query string on its own URL:
//   ?mode=burst       textures of 64 MiB made with texStorage2D in one loop until 1024 MiB (the Verifier's burst)
//   ?mode=upload      textures of 16 MiB made with texImage2D (pixels given) until 1024 MiB
//   ?mode=buffers     buffers of 32 MiB until 1024 MiB
//   ?mode=side        one texture of 16384 x 16
//   ?mode=canvas      a canvas 20000 pixels wide
//   ?mode=iframe      an iframe's window (where unwrapped functions live)
//   ?mode=reuse       64 MiB made and deleted 20 times (1280 MiB in all, never more than 64 held)
//   (no mode)         a valid one-second film
export async function build(E) {
  const q = new URL(import.meta.url).searchParams, mode = q.get('mode');
  const gl = mode && mode !== 'canvas' && mode !== 'iframe' ? document.createElement('canvas').getContext('webgl2') : null;
  window.keep = [];
  if (mode === 'burst') for (let got = 0; got < 1024; got += 64) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4096, 4096); window.keep.push(t); }
  if (mode === 'upload') { const px = new Uint8Array(2048 * 2048 * 4); for (let got = 0; got < 1024; got += 16) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2048, 2048, 0, gl.RGBA, gl.UNSIGNED_BYTE, px); window.keep.push(t); } }
  if (mode === 'buffers') for (let got = 0; got < 1024; got += 32) { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, 32 * 1048576, gl.STATIC_DRAW); window.keep.push(b); }
  if (mode === 'side') { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 16384, 16); }
  if (mode === 'canvas') { const c = document.createElement('canvas'); c.width = 20000; }
  if (mode === 'iframe') { const f = document.createElement('iframe'); document.body.appendChild(f); const w = f.contentWindow; w.WebGL2RenderingContext.prototype.texStorage2D; }
  if (mode === 'reuse') for (let i = 0; i < 20; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4096, 4096); gl.deleteTexture(t); }
  const { THREE } = E;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 100);
  const b = E.setLayer(E.box(1, 1, 1, E.two('#e23b33')), E.LAYER.MID); scene.add(b);
  return {
    end: 1, shots: [[0, 'a'], [0.5, 'b']],
    pose(t) { b.rotation.set(0, t, 0); cam.position.set(0, 0, 4); cam.lookAt(0, 0, 0); cam.updateProjectionMatrix(); return { scene, camera: cam, mb: 1 }; },
  };
}
