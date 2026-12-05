// ffmpeg and ffprobe for the render pipeline: the segment encode, probing, and the MP4's box order.
// The commands are those of docs/research/render-and-join.md, section "Recommended design", with one
// change found by measuring real frames (worker/README.md): a constant quantiser (-qp) and a fixed thread
// count in place of -crf, because with -crf the chunks joined did not decode to the same frames as the
// film encoded in one piece (75 of 90 frames differed), and x264's output changed with its thread count.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { RenderError } from './errors.mjs';
import { config } from './config.mjs';

export const W = 1080, H = 1920;

/** Runs a program; resolves with its stdout, rejects with a RenderError holding the end of its stderr. */
export function run(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => reject(new RenderError('encode', `${cmd} could not be started: ${e.message}`)));
    p.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString());
      else reject(new RenderError('encode', `${cmd} failed (exit ${code}): ${Buffer.concat(err).toString().trim().slice(-1500)}`));
    });
    if (input) p.stdin.end(input);
  });
}

let versionCache;
/** ffmpeg's own first line, e.g. "ffmpeg version 6.1.1-3ubuntu5". */
export function ffmpegVersion() {
  if (!versionCache) versionCache = execFileSync('ffmpeg', ['-version']).toString().split('\n')[0].replace(/\s+Copyright.*$/, '').trim();
  return versionCache;
}

/** The output size for a scale: 1080 x 1920 times the scale, rounded to even numbers (4:2:0 needs them). */
export function sizeFor(scale) {
  return { width: Math.round((W * scale) / 2) * 2, height: Math.round((H * scale) / 2) * 2 };
}

/** The GOP: half the frame rate when that is whole (YouTube: "GOP of half the frame rate"), else the frame rate. */
export const gopFor = (fps) => (fps % 2 === 0 ? fps / 2 : fps);

/**
 * The encoder settings of a segment: everything after the input, before the output name. These are
 * recorded with each segment, and segments with different settings are never joined (REQ-TECH-36).
 * Frames arrive already drawn at the segment's size (the engine draws at the scale), so nothing is scaled.
 * -flags +cgop: closed GOPs (no picture refers across a keyframe), which x264 does by default; stated so
 * the setting is part of the record and cannot silently change.
 */
export function encodeSettings({ fps, qp, threads }) {
  const g = gopFor(fps);
  return ['-c:v', 'libx264', '-preset', 'medium', '-qp', String(qp), '-threads', String(threads),
    '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(g), '-keyint_min', String(g), '-sc_threshold', '0',
    '-bf', '2', '-b_strategy', '0', '-flags', '+cgop', '-video_track_timescale', '15360', '-an'];
}

/**
 * REQ-TECH-95: the settings of the final's capped encode, after the join. The same picture structure as a segment's
 * (size untouched, GOP, closed GOPs, two B-frames, the fixed B-frame pattern and thread count, the time scale), but at
 * constant quality (-crf) with an upper limit on the rate: -maxrate and -bufsize, both `maxKbps` kilobits (a buffer
 * of one second at the cap). x264 applies a maximum rate only under a rate-controlled mode (CRF or a bitrate), not
 * under the constant quantiser the segments use (-qp), which is why the cap is a pass of its own (worker/README.md).
 */
export function cappedEncodeSettings({ fps, crf, threads, maxKbps }) {
  if (!(Number.isInteger(maxKbps) && maxKbps > 0)) throw new RenderError('bad-input', `the bitrate cap must be a whole number of kilobits per second, not ${maxKbps}`);
  const g = gopFor(fps);
  return ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-maxrate', `${maxKbps}k`, '-bufsize', `${maxKbps}k`, '-threads', String(threads),
    '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(g), '-keyint_min', String(g), '-sc_threshold', '0',
    '-bf', '2', '-b_strategy', '0', '-flags', '+cgop', '-video_track_timescale', '15360', '-an'];
}

/**
 * Encodes numbered PNGs (`pattern` like dir/%06d.png, numbered with the film's frame numbers) into one
 * video-only MP4 holding exactly `count` frames. With `single`, `pattern` is one PNG file.
 */
export async function encodeFrames({ pattern, first, count, fps, scale, out, qp, threads, single = false }) {
  const c = config();
  const settings = encodeSettings({ fps, qp: qp ?? c.ENCODE_QP, threads: threads ?? c.ENCODE_THREADS });
  const input = single ? ['-framerate', String(fps), '-i', pattern] : ['-framerate', String(fps), '-start_number', String(first), '-i', pattern];
  await run('ffmpeg', ['-v', 'error', '-y', ...input, '-frames:v', String(count), ...settings, '-f', 'mp4', out]);
  return settings;
}

/** ffprobe's view of a file: { format, streams }, with frames counted (decodes the file); `data` adds each stream's extradata. */
export async function probe(file, { count = true, data = false } = {}) {
  const args = ['-v', 'error', ...(count ? ['-count_frames'] : []), ...(data ? ['-show_data'] : []), '-show_streams', '-show_format', '-of', 'json', file];
  return JSON.parse(await run('ffprobe', args));
}

/** Picture types of the first `n` frames of a file's video, e.g. "IBBP". */
export async function pictTypes(file, n = 1) {
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `%+#${n}`, '-show_entries', 'frame=pict_type', '-of', 'csv=p=0', file]);
  return out.split('\n').map((s) => s.trim().replace(/,$/, '')).filter(Boolean).join('');
}

/** A media file's duration in seconds (container), or of its first audio stream. */
export async function durationOf(file) {
  const j = await probe(file, { count: false });
  const a = j.streams.find((s) => s.codec_type === 'audio');
  const d = Number((a && a.duration) || j.format.duration);
  if (!Number.isFinite(d)) throw new RenderError('audio', `cannot tell how long ${file} is`);
  return d;
}

/** The MP4's top-level boxes in file order: [{ type, offset, size }]. Used to check the index (moov) is first. */
export function topLevelBoxes(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size, head = Buffer.alloc(16), boxes = [];
    let off = 0;
    while (off + 8 <= total) {
      fs.readSync(fd, head, 0, 16, off);
      let size = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (size === 1) size = Number(head.readBigUInt64BE(8));
      else if (size === 0) size = total - off;
      if (size < 8) break;
      boxes.push({ type, offset: off, size });
      off += size;
    }
    return boxes;
  } finally {
    fs.closeSync(fd);
  }
}

/** sha256 of a file's bytes, hex. */
export function sha256File(file) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 20);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/**
 * Decodes the whole file and fails on the first decoding error or warning (ffprobe's frame count does not:
 * it exits 0 on damaged pictures). Returns the problem text, or '' if the file decodes cleanly.
 */
export async function decodeProblems(file) {
  try {
    const out = await new Promise((resolve) => {
      const p = spawn('ffmpeg', ['-v', 'warning', '-xerror', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
      const err = [];
      p.stderr.on('data', (d) => err.push(d));
      p.on('close', (code) => resolve({ code, text: Buffer.concat(err).toString().trim() }));
      p.on('error', (e) => resolve({ code: -1, text: e.message }));
    });
    return out.code === 0 && !out.text ? '' : (out.text || `ffmpeg exit ${out.code}`).slice(0, 600);
  } catch (e) { return String(e); }
}

/** How many edit-list boxes (elst) the file's index holds. */
export function editLists(file) {
  const moov = topLevelBoxes(file).find((b) => b.type === 'moov');
  if (!moov) return 0;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(moov.size);
    fs.readSync(fd, buf, 0, moov.size, moov.offset);
    let n = 0;
    const walk = (off, end) => {
      while (off + 8 <= end) {
        let size = buf.readUInt32BE(off); const type = buf.toString('latin1', off + 4, off + 8);
        if (size === 0) size = end - off;
        if (size < 8 || off + size > end) return;
        if (type === 'elst') n++;
        if (['moov', 'trak', 'edts', 'mdia', 'minf', 'stbl'].includes(type)) walk(off + 8, off + size);
        off += size;
      }
    };
    walk(8, moov.size);
    return n;
  } finally { fs.closeSync(fd); }
}
