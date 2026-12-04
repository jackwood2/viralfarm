// The Modal probe: starts ONE Modal Sandbox from the published worker image, measures, copies results out, and
// always terminates it (on success, on error, on Ctrl-C / SIGTERM). Measurement only, not the lib/host adapter.
// Results: docs/research/modal-probe-2026-12-04.md.
//
// Run from the repository root, with ONLY Modal's two token variables in the environment:
//
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0.20 gpu-check
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0.40 render --kind draft
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0.40 render --kind draft --gpu none --cpu 8
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0 status     # lists, starts nothing
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/probe.mjs --spend-limit 0 cleanup    # terminates the probe's sandboxes
//
// --spend-limit (USD) is required. Before creating anything the script computes the most the sandbox can cost:
// its hard lifetime (--lifetime, seconds; Modal kills it then) x (GPU rate + cpu x CPU rate + GiB x memory rate),
// with cpu = cpuLimit and memory = memoryLimit so billing's max(request, actual) cannot exceed the request; it
// refuses if that bound is over the limit. Rates: Modal's `modal billing rates` and modal.com/pricing, read
// 2026-12-04 (docs/handover/modal-probe.md). The token is read by the SDK from the environment; nothing here
// prints, logs or forwards it, and the sandbox gets only the variables set below.
//
// Options: --gpu T4|none (default T4), --cpu N (physical cores, default 4), --memory MiB (default 8192),
// --lifetime s (default 600), --image NAME (default viralfarm-worker-gpu), --app NAME (default viralfarm-modal-probe),
// --out DIR (default tmp/modal-probe/<time>-<command>), --sdk DIR (the npm package `modal`, default
// tmp/modal-js/node_modules/modal), --user UID (render/check as this uid via setpriv; 0 = root; default 1001),
// --network on (default: blockNetwork), render: --kind draft|final, --concurrency N (default 4).

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// ---- arguments --------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const command = positional[0];
const spendRaw = opt('spend-limit');
if (spendRaw === undefined || !Number.isFinite(Number(spendRaw)) || Number(spendRaw) < 0) {
  console.error('refused: --spend-limit <USD> is required (the most this run may cost; 0 for status/cleanup)');
  process.exit(2);
}
const spendLimit = Number(spendRaw);
if (!['gpu-check', 'render', 'status', 'cleanup'].includes(command)) {
  console.error('usage: probe.mjs --spend-limit <USD> gpu-check|render|status|cleanup [options]');
  process.exit(2);
}
const gpu = opt('gpu', 'T4');
const cpu = Number(opt('cpu', '4'));
const memoryMiB = Number(opt('memory', '8192'));
const lifetimeS = Number(opt('lifetime', '600'));
const imageName = opt('image', 'viralfarm-worker-gpu');
const appName = opt('app', 'viralfarm-modal-probe');
const uid = Number(opt('user', '1001'));
const blockNetwork = opt('network', 'off') !== 'on';
const kind = opt('kind', 'draft');
const concurrency = Number(opt('concurrency', '4'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = opt('out', path.join('tmp', 'modal-probe', `${stamp}-${command}${command === 'render' ? `-${kind}-${gpu}` : ''}`));

// USD per second (Modal, 2026-12-04): sandbox CPU and memory are the non-preemptible (3x) rates
const RATE = { cpuCore: 0.00003942, memGiB: 0.00000667, gpu: { T4: 0.000150, L4: 0.000206, A10: 0.000275, none: 0 } };
const perSecond = (RATE.gpu[gpu] ?? Infinity) + cpu * RATE.cpuCore + (memoryMiB / 1024) * RATE.memGiB;
const bound = command === 'status' || command === 'cleanup' ? 0 : perSecond * lifetimeS;

// ---- the SDK (installed in a scratch folder, not the repository's package.json) ---------------------------------
const sdkDir = path.resolve(opt('sdk', 'tmp/modal-js/node_modules/modal'));
const sdkEntry = createRequire(path.join(sdkDir, 'package.json')).resolve(sdkDir);
const { ModalClient } = await import(pathToFileURL(sdkEntry).href);

const log = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(' ')}`; console.log(line); if (fs.existsSync(outDir)) fs.appendFileSync(path.join(outDir, 'probe.log'), line + '\n'); };
const ms = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;

const modal = new ModalClient();
let sb = null;
let terminating = null;
async function terminate(why) {
  if (!sb) return;
  terminating ??= (async () => {
    const id = sb.sandboxId;
    try { await sb.terminate(); log(`terminated sandbox ${id} (${why})`); }
    catch (e) { log(`TERMINATE FAILED for ${id}: ${e?.message ?? e} -- stop it by hand: modal container list / modal app stop ${appName}`); }
  })();
  return terminating;
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => { log(`got ${sig}`); await terminate(sig); process.exit(130); });
}
process.on('unhandledRejection', async (e) => { log('unhandled', e?.stack ?? e); await terminate('error'); process.exit(1); });

async function sh(script, { timeoutMs = 120_000, env = {}, as = 0, binary = false } = {}) {
  const t = Date.now();
  const wrapped = as ? ['setpriv', `--reuid=${as}`, `--regid=${as}`, '--clear-groups', '--no-new-privs', 'bash', '-c', script] : ['bash', '-c', script];
  const p = await sb.exec(wrapped, { timeoutMs, env, mode: binary ? 'binary' : 'text', stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([binary ? p.stdout.readBytes() : p.stdout.readText(), p.stderr.readText ? p.stderr.readText() : '']);
  const code = await p.wait();
  return { out, err, code, ms: Date.now() - t };
}
const save = (name, text) => fs.writeFileSync(path.join(outDir, name), text);

async function main() {
  if (command === 'status' || command === 'cleanup') {
    let app;
    try { app = await modal.apps.fromName(appName); } catch { console.log(`no app ${appName}: nothing of the probe's exists`); return; }
    let n = 0;
    for await (const s of modal.sandboxes.list({ appId: app.appId })) {
      n++;
      const code = await s.poll();
      console.log(`sandbox ${s.sandboxId}: ${code === null ? 'RUNNING' : `finished (${code})`}`);
      if (command === 'cleanup' && code === null) { await s.terminate(); console.log(`  terminated ${s.sandboxId}`); }
    }
    console.log(`${n} sandbox(es) listed in app ${appName}`);
    return;
  }

  if (!Number.isFinite(perSecond)) throw new Error(`unknown GPU type ${gpu}: add its rate first`);
  if (bound > spendLimit) {
    console.error(`refused: this sandbox can cost up to $${bound.toFixed(4)} (${lifetimeS} s x $${perSecond.toFixed(6)}/s), over --spend-limit $${spendLimit}`);
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  log(`${command}: gpu ${gpu}, cpu ${cpu} (=limit), memory ${memoryMiB} MiB (=limit), lifetime ${lifetimeS} s, blockNetwork ${blockNetwork}, image ${imageName}; at most $${bound.toFixed(4)} ($${perSecond.toFixed(6)}/s)`);

  const app = await modal.apps.fromName(appName, { createIfMissing: true });
  const image = await modal.images.fromName(imageName);
  const params = {
    cpu, cpuLimit: cpu, memoryMiB, memoryLimitMiB: memoryMiB,
    timeoutMs: lifetimeS * 1000, idleTimeoutMs: Math.min(lifetimeS, 300) * 1000,
    blockNetwork, tags: { probe: 'viralfarm-modal-probe' },
    ...(gpu === 'none' ? {} : { gpu }),
  };
  const tCreate = Date.now();
  sb = await modal.sandboxes.create(app, image, params);
  const createMs = Date.now() - tCreate;
  log(`created sandbox ${sb.sandboxId} in ${(createMs / 1000).toFixed(1)} s (create() returns once scheduled)`);
  const first = await sh('true', { timeoutMs: 600_000 });
  const firstExecMs = Date.now() - tCreate;
  log(`first exec finished ${(firstExecMs / 1000).toFixed(1)} s after create() was called (exit ${first.code})`);
  const timing = { createMs, firstExecMs };

  if (command === 'gpu-check') await gpuCheck(timing);
  else await render(timing);
  save('timing.json', JSON.stringify(timing, null, 2));
}

// ---- step 3: what the sandbox has, and what headless Chrome draws with ------------------------------------------
const INSPECT = String.raw`
echo "== id"; id
echo "== kernel"; uname -a; cat /proc/version
echo "== cpu/mem"; nproc; grep -m1 "model name" /proc/cpuinfo; free -m; df -h / /tmp /dev/shm 2>&1
echo "== nvidia-smi"; nvidia-smi 2>&1 | head -30
nvidia-smi --query-gpu=name,driver_version,memory.total,compute_cap --format=csv 2>&1
echo "== devices"; ls -la /dev 2>&1 | grep -iE "nvidia|dri|kvm" ; ls -la /dev/dri /dev/nvidia-caps 2>&1
echo "== env (NVIDIA_*, MODAL_*: Modal's ids, no credentials)"; env | grep -E "^(NVIDIA|MODAL_|LD_|__EGL|__GLX)" | grep -viE "TOKEN|SECRET" | sort
echo "== graphics libraries (ldconfig)"; ldconfig -p | grep -iE "nvidia|libEGL|libGLES|libGLX|libGL\.|libvulkan|libcuda|libgbm" 2>&1
echo "== NVIDIA files anywhere"; find / -xdev \( -name 'libEGL_nvidia*' -o -name 'libnvidia-glcore*' -o -name 'libnvidia-eglcore*' -o -name 'libGLESv2_nvidia*' -o -name 'libGLX_nvidia*' -o -name 'libnvidia-gl*' -o -name 'nvidia_icd*.json' -o -name '*nvidia*.json' -o -name 'libcuda.so*' -o -name 'libnvidia-egl-gbm*' \) 2>/dev/null | sort
for d in /usr/share/glvnd/egl_vendor.d /etc/glvnd/egl_vendor.d /usr/share/vulkan/icd.d /etc/vulkan/icd.d /usr/share/egl/egl_external_platform.d; do echo "-- $d"; ls -la "$d" 2>&1; done
echo "== mounts (nvidia, lib, dev)"; grep -iE "nvidia|/usr/lib|/dev " /proc/self/mountinfo | head -40
echo "== capabilities"; grep -E "^Cap|NoNewPrivs|Seccomp" /proc/self/status
echo "== dmesg (gVisor prints its own)"; dmesg 2>&1 | head -8
echo "== network"; cat /proc/net/dev; getent hosts example.com || echo "dns: no answer"
timeout 8 node -e "fetch('https://example.com').then(r=>console.log('https fetch status', r.status)).catch(e=>console.log('https fetch error', e.cause?.code || e.message))"
echo "== users"; getent passwd 1000 1001; command -v setpriv; ls -ld /tmp /app /root
echo "== image marker"; cat /etc/viralfarm-worker-image; echo "ENGINE_BROWSER=$ENGINE_BROWSER"
`;

const RENDERER_JS = String.raw`
import { chromium } from '/app/node_modules/playwright-core/index.mjs';
const variants = JSON.parse(process.argv[2]);
const asRoot = process.getuid() === 0;
for (const v of variants) {
  if (v.nonRootOnly && asRoot) continue;
  const t = Date.now();
  let renderer = null, version = null, err = null;
  let b;
  try {
    b = await chromium.launch({ headless: true, args: v.args, timeout: 60000 });
    version = b.version();
    const p = await b.newPage();
    renderer = await p.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return 'NO WEBGL CONTEXT';
      const e = gl.getExtension('WEBGL_debug_renderer_info');
      return (e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) + ' | ' + gl.getParameter(gl.VERSION);
    });
  } catch (e) { err = String(e.message || e).split('\n').slice(0, 3).join(' '); }
  finally { try { await b?.close(); } catch {} }
  console.log(JSON.stringify({ name: v.name, args: v.args, browser: version, renderer, error: err, ms: Date.now() - t }));
}
`;
const VARIANTS = [
  { name: 'none', args: ['--no-sandbox'] },
  { name: 'enable-gpu', args: ['--enable-gpu', '--ignore-gpu-blocklist', '--no-sandbox'] },
  { name: 'gl-egl (ENGINE_BROWSER=gpu)', args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=gl-egl', '--no-sandbox'] },
  { name: 'vulkan (Chrome team)', args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface', '--enable-unsafe-webgpu', '--no-sandbox'] },
  { name: 'egl (no angle)', args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=egl', '--no-sandbox'] },
  // Chromium's own sandbox (no --no-sandbox): only meaningful as a non-root user
  { name: 'gl-egl WITH chromium sandbox', nonRootOnly: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=gl-egl'] },
];

async function gpuCheck(timing) {
  const insp = await sh(INSPECT, { timeoutMs: 180_000 });
  save('inspect-root.txt', insp.out + '\n--- stderr\n' + insp.err);
  log(`inspect (root): exit ${insp.code}, ${insp.ms} ms`);
  const prep = await sh(`mkdir -p /tmp/u${uid} && chown ${uid}:${uid} /tmp/u${uid} && echo ok`);
  const insU = await sh('id; grep -E "^Cap|NoNewPrivs" /proc/self/status; for f in /dev/nvidia* /dev/dri/*; do [ -e "$f" ] && { [ -r "$f" ] && [ -w "$f" ] && echo "rw $f" || echo "NO ACCESS $f"; }; done; true', { as: uid });
  save('inspect-user.txt', `prep: ${prep.out}${prep.err}\n` + insU.out + '\n--- stderr\n' + insU.err);
  log(`as uid ${uid}: exit ${insU.code}`);

  const b64 = Buffer.from(RENDERER_JS).toString('base64');
  await sh(`echo ${b64} | base64 -d > /tmp/renderer.mjs && chmod 644 /tmp/renderer.mjs`);
  const variantsArg = JSON.stringify(VARIANTS).replace(/'/g, "'\\''");
  for (const who of [0, uid]) {
    const r = await sh(`cd /tmp && HOME=/tmp/u${who || 'root'} && mkdir -p $HOME && export HOME && node /tmp/renderer.mjs '${variantsArg}'`, { timeoutMs: 400_000, as: who });
    save(`renderers-uid${who}.jsonl`, r.out + (r.err ? '\n--- stderr\n' + r.err.slice(-4000) : ''));
    log(`renderers as uid ${who}: exit ${r.code}, ${r.ms} ms`);
    for (const line of r.out.split('\n').filter(Boolean)) log('  ', line);
  }

  // the worker's own check: one frame in gpu mode (refuses a software renderer, records the renderer)
  const one = await sh(`export HOME=/tmp/u${uid}; cd /app && ENGINE_BROWSER=gpu ENGINE_GPU_RENDERER=NVIDIA node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --scale 0.5 --out /tmp/u${uid}/seg.mp4`, { timeoutMs: 300_000, as: uid });
  save('worker-one-frame.txt', `exit ${one.code}, ${one.ms} ms\n${one.out}\n--- stderr\n${one.err.slice(-4000)}`);
  log(`worker one frame (gpu mode, uid ${uid}): exit ${one.code}, ${one.ms} ms: ${one.out.slice(0, 400)} ${one.err.slice(-400)}`);
  const smi = await sh('nvidia-smi --query-gpu=name,memory.used,utilization.gpu --format=csv 2>&1');
  save('nvidia-smi-after.txt', smi.out);
  timing.workerOneFrameMs = one.ms;

  // does an exec's timeout kill the processes the command started? (evidence file 11: not documented)
  let to;
  try { to = await sh('sleep 301 & setsid sleep 302 & sleep 303', { timeoutMs: 3000 }); } catch (e) { to = { code: `threw ${e?.constructor?.name}: ${e?.message}` }; }
  await new Promise((r) => setTimeout(r, 2000));
  const left = await sh('ps -eo pid,ppid,pgid,args | grep -E "sleep 30[123]" | grep -v grep; echo end');
  save('exec-timeout.txt', `exec with timeoutMs 3000: ${JSON.stringify({ code: to.code, ms: to.ms })}\nleft running 2 s later:\n${left.out}`);
  log(`exec timeout: ${JSON.stringify({ code: to.code, ms: to.ms })}; left running: ${left.out.trim().replace(/\n/g, ' | ')}`);
}

// ---- step 4: the sample film's draft or final, as lib/render's driver runs it ----------------------------------
const DRIVER_JS = String.raw`
import fs from 'node:fs';
const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const say = (o) => process.stdout.write('\nVF_RESULT ' + JSON.stringify(o) + '\n');
try {
  const t0 = Date.now();
  const { renderFilm } = await import('/app/worker/plan.mjs');
  const { syncReport } = await import('/app/worker/sync.mjs');
  const words = JSON.parse(fs.readFileSync(spec.words, 'utf8'));
  const sync = await syncReport({ film: spec.film, beats: spec.beats, words, fps: spec.fps, scale: spec.scale });
  const t1 = Date.now();
  const r = await renderFilm({
    film: spec.film, audio: spec.audio, out: spec.out, draft: spec.draft, scale: spec.scale, fps: spec.fps,
    chunkFrames: spec.chunkFrames, concurrency: spec.concurrency, skipSync: true,
    lengthBounds: { min: spec.minSeconds, max: spec.maxSeconds },
    timeCheckMode: 'sampled', timeCheckSamples: 6,
  });
  const t2 = Date.now();
  const rec = r.record;
  say({ ok: true, syncMs: t1 - t0, renderMs: t2 - t1, syncOk: sync.ok,
        record: { frames: rec.frames, fps: rec.fps, width: rec.width, height: rec.height, seconds: rec.seconds, renderer: rec.renderer, browser: rec.browser, mode: rec.mode, image: rec.image, sha256: rec.sha256 } });
} catch (e) {
  say({ ok: false, code: (e && e.code) || 'error', message: String((e && e.message) || e).slice(0, 4000) });
}
`;

async function render(timing) {
  const draft = kind === 'draft';
  const wd = '/work';
  const spec = {
    film: '/engine/films/sample/film.js', audio: `${wd}/audio/voice.wav`, out: `${wd}/out/${kind}.mp4`, words: '/app/engine/films/sample/words.json',
    beats: [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 8 }, { shot: 'land', word: 15 }],
    draft, scale: draft ? 0.5 : 1, fps: draft ? 15 : 30, chunkFrames: draft ? 30 : 60, concurrency, minSeconds: 1, maxSeconds: 180,
  };
  const b64 = (s) => Buffer.from(s).toString('base64');
  const prep = await sh([
    `mkdir -p ${wd}/audio ${wd}/out ${wd}/home`,
    // the stand-in voice: 6.6 s of a 220 Hz tone, 48 kHz mono (tests/helpers/render-fixtures.ts toneWav)
    `ffmpeg -hide_banner -loglevel error -f lavfi -i sine=frequency=220:sample_rate=48000:duration=6.6 -ac 1 -c:a pcm_s16le ${wd}/audio/voice.wav`,
    `echo ${b64(DRIVER_JS)} | base64 -d > ${wd}/driver.mjs`,
    `echo ${b64(JSON.stringify(spec))} | base64 -d > ${wd}/spec.json`,
    uid ? `chown -R ${uid}:${uid} ${wd}` : 'true',
    'echo prepared',
  ].join(' && '));
  log(`prepared: ${prep.out.trim()} ${prep.err.trim()} (${prep.ms} ms)`);
  const env = {
    HOME: `${wd}/home`, ENGINE_BROWSER: gpu === 'none' ? 'swiftshader' : 'gpu', ENGINE_GPU_RENDERER: 'NVIDIA',
    DRAFT_MATCH_MAX: '1000000', DRAFT_MATCH_LOCAL_MAX: '1000000', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '180',
  };
  // the card's memory and busy share, sampled every second while the driver runs (stopped by a flag file)
  const smiLoop = gpu === 'none' ? null : sh('rm -f /tmp/stop-smi; while [ ! -e /tmp/stop-smi ]; do nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null; sleep 1; done', { timeoutMs: lifetimeS * 1000 });
  const run = await sh(`cd /app && node ${wd}/driver.mjs ${wd}/spec.json`, { timeoutMs: (lifetimeS - 30) * 1000, env, as: uid });
  timing.driverMs = run.ms;
  save(`driver-${kind}.txt`, `exit ${run.code}, ${run.ms} ms\n${run.out}\n--- stderr\n${run.err.slice(-8000)}`);
  const line = run.out.split('\n').reverse().find((l) => l.startsWith('VF_RESULT '));
  const result = line ? JSON.parse(line.slice(10)) : { ok: false, code: 'no-result', message: run.err.slice(-600) };
  log(`driver (${kind}, ${gpu}, ${cpu} cores, ${concurrency} browsers, uid ${uid}): exit ${run.code}, ${(run.ms / 1000).toFixed(1)} s: ${JSON.stringify(result).slice(0, 900)}`);
  timing.result = result;
  if (smiLoop) {
    await sh('touch /tmp/stop-smi');
    const smi = await smiLoop;
    const rows = smi.out.trim().split('\n').map((l) => l.split(',').map(Number)).filter((r) => r.length === 2 && r.every(Number.isFinite));
    timing.gpuSamples = rows.length;
    timing.gpuMemPeakMiB = Math.max(0, ...rows.map((r) => r[0]));
    timing.gpuBusyAvgPct = rows.length ? +(rows.reduce((a, r) => a + r[1], 0) / rows.length).toFixed(1) : null;
    save(`nvidia-smi-${kind}.csv`, smi.out);
    log(`card: ${rows.length} samples, memory peak ${timing.gpuMemPeakMiB} MiB, busy average ${timing.gpuBusyAvgPct} %`);
  }
  if (result.ok) {
    const t = Date.now();
    const f = await sh(`cat ${wd}/out/${kind}.mp4`, { binary: true, timeoutMs: 300_000 });
    const local = path.join(outDir, `${kind}-${gpu}.mp4`);
    fs.writeFileSync(local, Buffer.from(f.out));
    timing.copyOutMs = Date.now() - t;
    timing.bytes = f.out.length;
    log(`copied out ${local}: ${f.out.length} bytes in ${ms(t)}`);
  }
}

const tAll = Date.now();
try {
  await main();
} catch (e) {
  log('ERROR', e?.stack ?? e);
  process.exitCode = 1;
} finally {
  await terminate('done');
  if (sb) log(`sandbox lifetime as seen here: ${ms(tAll)}`);
  try { modal.close?.(); } catch {}
}
