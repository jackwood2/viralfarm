// Which worker image a segment was drawn in (REQ-TECH-36, 44): a measurement, not a declaration. It hashes,
// at run time, the files that decide a segment's pixels and its encoding, so it changes when any of them
// changes, whatever any label says:
//   - the engine, the worker, the lock file, three.js and Playwright (the repository's files);
//   - the ffmpeg build (its full -version text) and, in the image, the ffmpeg binary and its libraries
//     (libav*, libsw*, libpostproc, libx264);
//   - in the image: the browser (every file of Playwright's Chromium and headless shell, which include
//     SwiftShader), the fonts and fontconfig (/usr/share/fonts, /etc/fonts, the image's own configuration,
//     libfontconfig, libfreetype, libharfbuzz, and the effective configuration as fc-list and fc-match
//     report it with an empty home), Mesa and Vulkan (libGL*, libEGL*, libgallium*, libvulkan*, libLLVM*, the dri drivers),
//     and the installed package list with versions; and the machine's architecture.
// Computed once per process (a few seconds in the image) and kept. Outside the image the browser and fonts
// are the developer's own and are not hashed: the identity then starts "local".
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Written by the image's build: its presence says this process runs in the worker image. */
export const IMAGE_ID_FILE = '/etc/viralfarm-worker-image';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every regular file under `p` (following links), sorted, each once by its real path. */
function filesUnder(p, seen) {
  let st;
  try { st = fs.statSync(p); } catch { return []; }
  if (st.isFile()) { const r = fs.realpathSync(p); if (seen.has(r)) return []; seen.add(r); return [p]; }
  if (!st.isDirectory()) return [];
  return fs.readdirSync(p).sort().flatMap((n) => filesUnder(path.join(p, n), seen));
}

/** Files in `dir` whose names start with one of `prefixes`. */
const named = (dir, prefixes) => { try { return fs.readdirSync(dir).sort().filter((n) => prefixes.some((x) => n.startsWith(x))).map((n) => path.join(dir, n)); } catch { return []; } };

/** The parts measured, as [label, paths]. Exported so the test and the report can list them. */
export function measuredParts(inImage = fs.existsSync(IMAGE_ID_FILE)) {
  const parts = [['repository', ['engine', 'worker', 'package-lock.json', 'node_modules/three', 'node_modules/playwright-core'].map((x) => path.join(repo, x))]];
  if (!inImage) return parts;
  const lib = named('/usr/lib', ['aarch64-linux-gnu', 'x86_64-linux-gnu'])[0] || '/usr/lib';
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH || '/ms-playwright';
  parts.push(['browser', named(browsers, ['chromium'])]);
  parts.push(['fonts', ['/usr/share/fonts', '/etc/fonts', '/opt/viralfarm/fontconfig', ...named(lib, ['libfontconfig', 'libfreetype', 'libharfbuzz'])]]);
  // libnvidia-*: in a container started with the graphics card (worker/Dockerfile.gpu) the NVIDIA driver's graphics
  // libraries are put in by the host's container toolkit and decide the pixels; none exists in the software image, so
  // they change nothing there. (libEGL_nvidia, libGLESv2_nvidia and libGLX_nvidia are already under libGL / libEGL.)
  parts.push(['graphics', [...named(lib, ['libGL', 'libEGL', 'libgallium', 'libvulkan', 'libLLVM', 'libglapi', 'libgbm', 'libnvidia-glcore', 'libnvidia-eglcore', 'libnvidia-glsi', 'libnvidia-gpucomp', 'libnvidia-glvkspirv', 'libnvidia-tls']), path.join(lib, 'dri')]]);
  parts.push(['ffmpeg', ['/usr/bin/ffmpeg', ...named(lib, ['libavcodec', 'libavformat', 'libavfilter', 'libavutil', 'libswscale', 'libswresample', 'libpostproc', 'libx264'])]]);
  return parts;
}

let cached = null;
export function imageIdentity() {
  if (cached) return cached;
  const inImage = fs.existsSync(IMAGE_ID_FILE);
  const h = crypto.createHash('sha256'), buf = Buffer.alloc(1 << 20), seen = new Set();
  const add = (label, data) => { h.update(label + '\0'); h.update(data); h.update('\0'); };
  add('arch', os.arch());
  try { add('ffmpeg', execFileSync('ffmpeg', ['-version']).toString()); } catch { add('ffmpeg', 'missing'); }
  if (inImage) {
    try { add('packages', execFileSync('dpkg-query', ['-W', '-f', '${Package} ${Version}\n']).toString()); } catch { add('packages', 'unknown'); }
    // the effective font configuration, as the browser will see it (the image's configuration, an empty home):
    // every font fontconfig offers and what the lettering's family resolves to
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-identity-'));
    try {
      const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, FONTCONFIG_FILE: process.env.ENGINE_FONTCONFIG || '/opt/viralfarm/fontconfig/fonts.conf' };
      add('fontconfig', execFileSync('fc-list', ['--format', '%{file}|%{family}|%{style}|%{antialias}|%{hinting}|%{hintstyle}\n'], { env }).toString().split('\n').sort().join('\n'));
      add('fontmatch', execFileSync('fc-match', ['-v', 'Helvetica Neue:weight=200'], { env }).toString());
    } catch (e) { add('fontconfig', `unavailable: ${e.message}`); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
  for (const [label, roots] of measuredParts(inImage)) {
    for (const root of roots) {
      for (const f of filesUnder(root, seen)) {
        h.update(`${label}:${f}\0`);
        const fd = fs.openSync(f, 'r');
        try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
      }
    }
  }
  const digest = h.digest('hex').slice(0, 16);
  cached = inImage ? `viralfarm-worker ${os.arch()} ${digest}` : `local ${os.platform()}-${os.arch()} ${digest}`;
  return cached;
}
