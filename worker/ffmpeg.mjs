// ffmpeg and ffprobe for the render pipeline: the segment encode, probing, and the MP4's box order.
// The commands are those of docs/research/render-and-join.md, section "Recommended design", with one
// change found by measuring real frames (worker/README.md): a constant quantiser (-qp) and a fixed thread
// count in place of -crf, because with -crf the chunks joined did not decode to the same frames as the
// film encoded in one piece (75 of 90 frames differed), and x264's output changed with its thread count.
import fs from 'node:fs';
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
 */
export function encodeSettings({ fps, scale, qp, threads }) {
  const { width, height } = sizeFor(scale);
  const g = gopFor(fps);
  const vf = scale === 1 ? [] : ['-vf', `scale=${width}:${height}:flags=lanczos`];
  return [...vf, '-c:v', 'libx264', '-preset', 'medium', '-qp', String(qp), '-threads', String(threads),
    '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(g), '-keyint_min', String(g), '-sc_threshold', '0',
    '-bf', '2', '-b_strategy', '0', '-video_track_timescale', '15360', '-an'];
}

/**
 * Encodes numbered PNGs (`pattern` like dir/%06d.png, numbered with the film's frame numbers) into one
 * video-only MP4 holding exactly `count` frames. With `single`, `pattern` is one PNG file.
 */
export async function encodeFrames({ pattern, first, count, fps, scale, out, qp, threads, single = false }) {
  const c = config();
  const settings = encodeSettings({ fps, scale, qp: qp ?? c.ENCODE_QP, threads: threads ?? c.ENCODE_THREADS });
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
