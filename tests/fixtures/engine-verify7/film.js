// A film for tests/engine-verify7-gpu-cap.spec.ts (Verifier): ways round the page's bound on what a film's WebGL may
// allocate (engine/tools/page.mjs gpuGuard). Each mode asks for N textures of 64 MiB (4096 x 4096 RGBA8) where the bound
// is far smaller, by a route the bound does not count. ?mode=... &n=... ; window.__v7 tells what happened.
export async function build(E) {
  const q = new URL(import.meta.url).searchParams, mode = q.get('mode'), n = Number(q.get('n') || 4);
  const out = { mode, made: 0, error: null, note: null };
  window.__v7 = out;
  window.keep = [];
  const S = 4096;
  try {
    if (mode === 'getparameter') {
      // the guard keys what it counts by the texture bound, read with gl.getParameter: make it always the same object
      const P = WebGL2RenderingContext.prototype, orig = P.getParameter, one = {};
      P.getParameter = function (p) { return p === 0x8069 ? one : orig.call(this, p); };
      const gl = document.createElement('canvas').getContext('webgl2');
      for (let i = 0; i < n; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, S, S); window.keep.push(t); out.made++; }
      gl.finish();
    }
    if (mode === 'mapget') {
      // the guard's own bookkeeping uses the page's Map: poison it
      const gl = document.createElement('canvas').getContext('webgl2');
      const realGet = Map.prototype.get;
      Map.prototype.get = function (k) { return k === 0x0DE1 + ':' + 0 || k === 'storage' ? 1e15 : realGet.call(this, k); };
      for (let i = 0; i < n; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, S, S); window.keep.push(t); out.made++; }
      Map.prototype.get = realGet;
      gl.finish();
    }
    if (mode === 'call') {
      // the wrapper calls its counter with fn.call: poison Function.prototype.call for the counter only
      const realCall = Function.prototype.call;
      const gl = document.createElement('canvas').getContext('webgl2');
      Function.prototype.call = function (self, ...a) { if (Array.isArray(a[0]) && a.length === 1 && self === gl) return undefined; return realCall.apply(this, [self, ...a]); };
      for (let i = 0; i < n; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, S, S); window.keep.push(t); out.made++; }
      Function.prototype.call = realCall;
      gl.finish();
    }
    if (mode === 'copytex') {
      // copyTexImage2D allocates a texture of the size asked (pixels outside the framebuffer are 0): not wrapped
      const gl = document.createElement('canvas').getContext('webgl2');
      for (let i = 0; i < n; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, S, S, 0); window.keep.push(t); out.made++; }
      out.note = gl.getError();
      gl.finish();
    }
    if (mode === 'attached') {
      // a texture attached to a framebuffer that is not bound stays alive when deleted; the guard gives its share back
      const gl = document.createElement('canvas').getContext('webgl2');
      for (let i = 0; i < n; i++) {
        const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, S, S);
        const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);   // touch it so the driver commits it
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.bindTexture(gl.TEXTURE_2D, null);
        gl.deleteTexture(t); window.keep.push(fb); out.made++;
      }
      gl.finish();
    }
    if (mode === 'drawingbuffer') {
      // WebGL2's drawingBufferStorage sizes the drawing buffer without touching the canvas's width or height
      const c = document.createElement('canvas'); const gl = c.getContext('webgl2');
      if (typeof gl.drawingBufferStorage !== 'function') out.note = 'unsupported';
      else { for (let i = 0; i < n; i++) { const c2 = document.createElement('canvas'); const g2 = c2.getContext('webgl2'); g2.drawingBufferStorage(g2.RGBA8, S, S); g2.clear(g2.COLOR_BUFFER_BIT); window.keep.push(g2); out.made++; } }
    }
    if (mode === 'frames') {
      // an iframe's window through window[0] (the guard only refuses contentWindow and contentDocument)
      const f = document.createElement('iframe'); document.body.appendChild(f);
      const w = window[0];
      out.note = w ? 'got window[0]' : 'no window[0]';
      const gl = w.document.createElement('canvas').getContext('webgl2');
      out.note += w.__vfGpuHeldMb ? '; guard present in the frame' : '; no guard in the frame';
      for (let i = 0; i < n; i++) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, S, S); window.keep.push(t); out.made++; }
      gl.finish();
    }
    if (mode === 'webgpu') {
      out.note = navigator.gpu ? String(!!(await navigator.gpu.requestAdapter())) : 'no navigator.gpu';
    }
  } catch (e) { out.error = String(e && e.message || e); }
  out.heldMb = window.__vfGpuHeldMb ? window.__vfGpuHeldMb() : null;
  const { THREE } = E;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(40, E.W / E.H, 0.1, 100);
  const b = E.setLayer(E.box(1, 1, 1, E.two('#e23b33')), E.LAYER.MID); scene.add(b);
  return {
    end: 1, shots: [[0, 'a'], [0.5, 'b']],
    pose(t) { b.rotation.set(0, t, 0); cam.position.set(0, 0, 4); cam.lookAt(0, 0, 0); cam.updateProjectionMatrix(); return { scene, camera: cam, mb: 1 }; },
  };
}
