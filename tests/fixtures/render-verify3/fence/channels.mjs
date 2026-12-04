// Verifier phase 3 (REQ-TECH-38): ways out of the page that go around the page-start guard, which replaces
// Worker, SharedWorker and RTCPeerConnection on the film's own window. A same-origin iframe made by the film has
// a window of its own, with the browser's own constructors. Used by tests/render-verify3-fence.spec.ts.
// U is http://127.0.0.1:<port>, H is 127.0.0.1:<port>.
const frame = `const f = document.createElement('iframe'); document.body.appendChild(f); const w = f.contentWindow;`;
const blob = (code) => `URL.createObjectURL(new Blob([${JSON.stringify(code)}.replace(/HOST/g, H).replace(/URL/g, U)], { type: 'text/javascript' }))`;
export const CHANNELS = {
  iframeWorkerWebSocket: `${frame} new w.Worker(${blob("const s = new WebSocket('ws://HOST/iframe-worker-ws'); s.onerror = () => {};")});`,
  iframeWorkerFetch: `${frame} new w.Worker(${blob("fetch('URL/iframe-worker-fetch').catch(() => {});")});`,
  iframeSharedWorkerFetch: `${frame} new w.SharedWorker(${blob("fetch('URL/iframe-shared-fetch').catch(() => {});")});`,
  iframeWebRTC: `${frame} const pc = new w.RTCPeerConnection({ iceServers: [{ urls: 'stun:' + H }, { urls: 'turn:' + H + '?transport=tcp', username: 'u', credential: 'c' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); window.__pc = pc;`,
  popupWorkerWebSocket: `const w = window.open(''); if (w) new w.Worker(${blob("const s = new WebSocket('ws://HOST/popup-worker-ws'); s.onerror = () => {};")});`,
  iframeStorage: `${frame} w.localStorage.setItem('k', 'v'); console.warn('probe: iframe localStorage ' + w.localStorage.getItem('k'));`,
};

export function filmSource(name, port) {
  const code = CHANNELS[name];
  return `// fence probe (Verifier phase 3): ${name}
export async function build(E) {
  const { THREE } = E;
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
