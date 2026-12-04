// Verifier phase 2 (REQ-TECH-38): the ways a film page can reach out, used by tests/render-verify2-fence.spec.ts.
// Each is run once in the page on the film's first pose (after the page is ready). U is http://127.0.0.1:<port>, H is 127.0.0.1:<port>.
export const CHANNELS = {
  fetch: `fetch(U + '/fetch').catch(() => {});`,
  xhr: `const x = new XMLHttpRequest(); x.open('GET', U + '/xhr'); x.onerror = () => {}; x.send();`,
  img: `const i = new Image(); i.src = U + '/img.png';`,
  script: `const s = document.createElement('script'); s.src = U + '/s.js'; s.onerror = () => {}; document.head.appendChild(s);`,
  stylesheet: `const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = U + '/s.css'; document.head.appendChild(l);`,
  cssBackground: `const d = document.createElement('div'); d.style.cssText = 'position:absolute;width:4px;height:4px;background:url(' + U + '/bg.png)'; document.body.appendChild(d);`,
  font: `new FontFace('x', 'url(' + U + '/f.woff2)').load().catch(() => {});`,
  dynamicImport: `import(U + '/m.js').catch(() => {});`,
  iframe: `const f = document.createElement('iframe'); f.src = U + '/frame'; document.body.appendChild(f);`,
  formPostNewWindow: `const f = document.createElement('form'); f.method = 'POST'; f.action = U + '/form'; f.target = '_blank'; const i = document.createElement('input'); i.name = 'leak'; i.value = 'x'; f.appendChild(i); document.body.appendChild(f); f.submit();`,
  windowOpen: `window.open(U + '/popup');`,
  beacon: `navigator.sendBeacon(U + '/beacon', 'leak');`,
  eventSource: `const e = new EventSource(U + '/es'); e.onerror = () => e.close();`,
  websocket: `const w = new WebSocket('ws://' + H + '/ws'); w.onerror = () => {};`,
  workerFetch: `new Worker(URL.createObjectURL(new Blob(["fetch('" + U + "/worker').catch(()=>{})"], { type: 'text/javascript' })));`,
  workerWebSocket: `new Worker(URL.createObjectURL(new Blob(["const w = new WebSocket('ws://" + H + "/wws'); w.onerror=()=>{}"], { type: 'text/javascript' })));`,
  sharedWorkerFetch: `try { new SharedWorker(URL.createObjectURL(new Blob(["fetch('" + U + "/shared').catch(()=>{})"], { type: 'text/javascript' }))); } catch (e) {}`,
  serviceWorker: `navigator.serviceWorker && navigator.serviceWorker.register('sw.js').catch(() => {});`,
  dataIframeFetch: `const f = document.createElement('iframe'); f.src = 'data:text/html,' + encodeURIComponent("<script>fetch('" + U + "/dataframe').catch(()=>{})<\\/script>"); document.body.appendChild(f);`,
  blobIframeFetch: `const f = document.createElement('iframe'); f.src = URL.createObjectURL(new Blob(["<script>fetch('" + U + "/blobframe').catch(()=>{})<\\/script>"], { type: 'text/html' })); document.body.appendChild(f);`,
  dnsPrefetch: `const l = document.createElement('link'); l.rel = 'dns-prefetch'; l.href = U; document.head.appendChild(l);`,
  preconnect: `const l = document.createElement('link'); l.rel = 'preconnect'; l.href = U; document.head.appendChild(l);`,
  prefetch: `const l = document.createElement('link'); l.rel = 'prefetch'; l.href = U + '/prefetch'; document.head.appendChild(l);`,
  modulepreload: `const l = document.createElement('link'); l.rel = 'modulepreload'; l.href = U + '/mp.js'; document.head.appendChild(l);`,
  anchorPing: `const a = document.createElement('a'); a.href = '#x'; a.ping = U + '/ping'; document.body.appendChild(a); a.click();`,
  video: `const v = document.createElement('video'); v.src = U + '/v.mp4'; v.preload = 'auto'; document.body.appendChild(v);`,
  webrtc: `const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + H }, { urls: 'turn:' + H + '?transport=tcp', username: 'u', credential: 'c' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); window.__pc = pc;`,
  protocolRelative: `fetch('//' + H + '/pr').catch(() => {});`,
};

export function filmSource(name, port) {
  const code = CHANNELS[name];
  return `// fence probe: ${name}
export async function build(E) {
  const { THREE, LAYER } = E;
  const U = 'http://127.0.0.1:${port}', H = '127.0.0.1:${port}';
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const cam = E.camera(40);
  let fired = false;
  return { end: 2, shots: [[0, 'one']], pose(t) {
    if (!fired) { fired = true; try { ${code} } catch (e) { console.warn('probe threw: ' + e.message); } }
    E.look(cam, E.V(0, 1.6, 8), E.V(0, 1, 0), 40); return { scene, camera: cam, mb: 1 };
  } };
}
`;
}
