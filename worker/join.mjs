// Joins segments written by render() and attaches the audio (REQ-TECH-34, 35, 36, 31).
//
// Library:  import { join } from './worker/join.mjs'
//           await join({ segments: ['seg_000000.mp4', 'seg_000060.mp4'], audio: 'voice.wav', out: 'film.mp4' })
// Command:  node worker/join.mjs --audio voice.wav [--audio sound.wav] --out film.mp4 [--min-seconds 1 --max-seconds 180] seg_*.mp4
//
// Refuses segments whose records differ in film, size, frame rate, renderer, browser, image or encoder
// settings (one film is drawn on one kind of machine), segments that are not contiguous, and a segment
// whose file does not hold the frames its record says. Joins without encoding the pictures again
// (ffmpeg's concat demuxer, -c copy). Mixes the audio files into one track, encodes it once (AAC, 48 kHz,
// stereo), pads it with silence to the picture's length, and refuses audio longer than the picture by
// more than a frame rather than cut it. Writes the MP4 with its index at the front (+faststart).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError } from './errors.mjs';
import { readRecord, recordPath, parseArgs, runCommand } from './render.mjs';
import { run, probe, durationOf, topLevelBoxes } from './ffmpeg.mjs';

/** Record fields that must be identical in every segment of one film. */
export const MUST_MATCH = ['film', 'fps', 'scale', 'width', 'height', 'renderer', 'browser', 'mode', 'image', 'encoder'];

/**
 * Joins `segments` (paths, any order) into `out` with `audio` (a path or several, mixed).
 * `lengthBounds: { min, max }` (seconds) refuses a film outside them; `expectFrames` refuses a join
 * that does not cover exactly that many frames; `extra` is merged into the written record.
 * Returns the record (also written to `<out>.json`).
 */
export async function join({ segments, audio, out, lengthBounds = null, expectFrames = null, extra = {} } = {}) {
  if (!Array.isArray(segments) || !segments.length) throw new RenderError('bad-input', 'join needs at least one segment');
  if (!out || !/\.mp4$/.test(out)) throw new RenderError('bad-input', `out must be a .mp4 path, not ${out}`);
  const audios = [].concat(audio || []);
  if (!audios.length) throw new RenderError('audio', 'join needs the audio: the voiceover, and any sounds to mix with it');
  for (const a of audios) if (!fs.existsSync(a)) throw new RenderError('audio', `the audio file ${a} does not exist`);

  // every segment has a record, and every record agrees on how the film was drawn and encoded
  const segs = segments.map((s) => ({ file: path.resolve(s), rec: readRecord(s) }));
  const first = segs[0];
  for (const s of segs.slice(1)) {
    for (const k of MUST_MATCH) {
      const a = JSON.stringify(first.rec[k]), b = JSON.stringify(s.rec[k]);
      if (a !== b) throw new RenderError('join-mismatch', `${path.basename(s.file)} differs from ${path.basename(first.file)} in its ${k}: ${b} against ${a}. One film is drawn on one kind of machine, with one image and one encoder setting; these segments cannot be joined`, { field: k });
    }
  }
  // contiguous, in frame order
  segs.sort((a, b) => a.rec.first - b.rec.first);
  for (let i = 1; i < segs.length; i++) {
    const prevEnd = segs[i - 1].rec.first + segs[i - 1].rec.count, next = segs[i].rec.first;
    if (next !== prevEnd) {
      const what = next > prevEnd ? `a gap of ${next - prevEnd} frames` : `an overlap of ${prevEnd - next} frames`;
      throw new RenderError('join-gap', `the segments are not contiguous: ${path.basename(segs[i - 1].file)} ends before frame ${prevEnd}, ${path.basename(segs[i].file)} starts at frame ${next} (${what})`);
    }
  }
  const frames = segs.reduce((n, s) => n + s.rec.count, 0);
  if (expectFrames !== null && frames !== expectFrames) throw new RenderError('join-gap', `the segments hold frames ${segs[0].rec.first} to ${segs[0].rec.first + frames - 1}, not the ${expectFrames} frames of the film`);
  const { fps } = first.rec;
  const seconds = frames / fps;
  if (lengthBounds && (seconds < lengthBounds.min || seconds > lengthBounds.max)) {
    throw new RenderError('length', `the film is ${seconds.toFixed(3)} s long; it must be between ${lengthBounds.min} and ${lengthBounds.max} s (MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS)`);
  }
  // each file holds what its record says, as one video stream and no audio, with the same parameter sets
  // (SPS and PPS, the stream's extradata) as every other: the join copies the coded pictures as they are
  let params = null;
  for (const s of segs) {
    const j = await probe(s.file, { data: true });
    const v = j.streams.filter((x) => x.codec_type === 'video');
    if (v.length !== 1 || j.streams.length !== 1) throw new RenderError('join-mismatch', `${path.basename(s.file)} should hold one video stream and nothing else`);
    if (Number(v[0].nb_read_frames) !== s.rec.count) throw new RenderError('join-mismatch', `${path.basename(s.file)} holds ${v[0].nb_read_frames} frames, but its record says ${s.rec.count}`);
    if (params === null) params = v[0].extradata;
    else if (v[0].extradata !== params) throw new RenderError('join-mismatch', `${path.basename(s.file)} has different H.264 parameter sets from ${path.basename(segs[0].file)}; it was not encoded with the same settings`);
  }
  // the audio: never longer than the picture by more than a frame (it would be cut)
  const audioSeconds = Math.max(...(await Promise.all(audios.map(durationOf))));
  if (audioSeconds > seconds + 1 / fps + 1e-6) {
    throw new RenderError('audio', `the audio (${audioSeconds.toFixed(3)} s) is longer than the picture (${seconds.toFixed(3)} s) by more than one frame; it would be cut. Render more frames or shorten the audio`);
  }

  const outAbs = path.resolve(out), partial = outAbs.replace(/\.mp4$/, '.partial.mp4'), work = outAbs.replace(/\.mp4$/, '.join');
  for (const f of [outAbs, recordPath(outAbs), partial]) fs.rmSync(f, { force: true });
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  try {
    // 1. the pictures, joined without being encoded again: every packet copied byte for byte (auto_convert 0
    //    stops the concat demuxer rewriting H.264 packets with in-band parameter sets)
    const list = path.join(work, 'list.txt'), video = path.join(work, 'video.mp4');
    fs.writeFileSync(list, segs.map((s) => `file '${s.file.replace(/'/g, "'\\''")}'\n`).join(''));
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-auto_convert', '0', '-i', list, '-c', 'copy', '-f', 'mp4', video]);

    // 2. the audio, mixed into one track, padded to the picture's length, encoded once, attached
    const D = seconds.toFixed(6);
    const inputs = audios.flatMap((a) => ['-i', path.resolve(a)]);
    const norm = audios.map((_, i) => `[${i + 1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    const mixed = audios.length === 1 ? '[a0]' : `${audios.map((_, i) => `[a${i}]`).join('')}amix=inputs=${audios.length}:normalize=0:duration=longest[m];[m]`;
    const filter = [...norm, `${mixed}apad=whole_dur=${D},atrim=end=${D}[aout]`].join(';');
    await run('ffmpeg', ['-v', 'error', '-y', '-i', video, ...inputs, '-filter_complex', filter,
      '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-f', 'mp4', partial]);

    // 3. check what was written
    const j = await probe(partial);
    const v = j.streams.filter((x) => x.codec_type === 'video'), a = j.streams.filter((x) => x.codec_type === 'audio');
    if (v.length !== 1 || a.length !== 1) throw new RenderError('encode', `the film should hold one video and one audio stream; it holds ${j.streams.map((s) => s.codec_type).join(', ')}`);
    if (Number(v[0].nb_read_frames) !== frames) throw new RenderError('encode', `the joined film holds ${v[0].nb_read_frames} frames, not ${frames}`);
    const aSec = Number(a[0].duration), vSec = Number(v[0].duration);
    if (!(Math.abs(aSec - vSec) <= 1 / fps)) throw new RenderError('encode', `the audio (${aSec} s) and the picture (${vSec} s) differ by more than one frame`);
    const boxes = topLevelBoxes(partial).map((b) => b.type);
    if (!(boxes.indexOf('moov') >= 0 && boxes.indexOf('moov') < boxes.indexOf('mdat'))) throw new RenderError('encode', `the index (moov) is not before the media (mdat): ${boxes.join(' ')}`);
    fs.renameSync(partial, outAbs);

    const rec = {
      kind: 'film', version: 1, film: first.rec.film, frames, fps, width: first.rec.width, height: first.rec.height,
      seconds, audioSeconds: aSec, videoSeconds: vSec,
      renderer: first.rec.renderer, browser: first.rec.browser, mode: first.rec.mode, image: first.rec.image, encoder: first.rec.encoder,
      segments: segs.map((s) => ({ file: path.basename(s.file), first: s.rec.first, count: s.rec.count })),
      audio: audios.map((x) => path.basename(x)), file: path.basename(outAbs), ...extra,
    };
    fs.writeFileSync(recordPath(outAbs), JSON.stringify(rec, null, 2));
    return rec;
  } catch (e) {
    for (const f of [outAbs, recordPath(outAbs), partial]) fs.rmSync(f, { force: true });
    throw e;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCommand(async () => {
    const a = parseArgs(process.argv.slice(2));
    const bounds = a.minSeconds !== undefined || a.maxSeconds !== undefined ? { min: Number(a.minSeconds ?? 0), max: Number(a.maxSeconds ?? Infinity) } : null;
    return join({ segments: a._, audio: a.audio, out: a.out, lengthBounds: bounds });
  });
}
