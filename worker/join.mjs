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
//
// REQ-TECH-95 (decision 119): with `maxVideoKbps` (renderFilm passes FINAL_MAX_VIDEO_KBPS for a final, never for a
// draft), the joined pictures are encoded once more, at constant quality under that cap (cappedEncodeSettings), before
// the audio is attached; the segments and their join are unchanged, and the record names both encodes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError } from './errors.mjs';
import { readRecord, recordPath, parseArgs, runCommand, checkedFrames, sampledFrames, randomFrames, draftMatchFrames, firstFrameMd5 } from './render.mjs';
import { imageIdentity } from './identity.mjs';
import { config } from './config.mjs';
import { run, probe, durationOf, topLevelBoxes, sha256File, decodeProblems, editLists, cappedEncodeSettings, ffmpegVersion } from './ffmpeg.mjs';

/** Record fields that must be identical in every segment of one film. */
export const MUST_MATCH = ['film', 'filmHash', 'fps', 'scale', 'width', 'height', 'gop', 'filmFrames', 'renderer', 'browser', 'mode', 'image', 'encoder'];

/** The AAC encoder's priming: the silent samples it puts before the first input sample (ffmpeg's aac: 1024). */
export const AAC_PRIMING = 1024;

/**
 * Joins `segments` (paths, any order) into `out` with `audio` (a path or several, mixed).
 * `lengthBounds: { min, max }` (seconds) refuses a film outside them; `expectFrames` refuses a join
 * that does not cover exactly that many frames; `extra` is merged into the written record.
 * Returns the record (also written to `<out>.json`).
 */
export async function join({ segments, audio, out, lengthBounds = null, expectFrames = null, extra = {}, maxVideoKbps = null } = {}) {
  if (!Array.isArray(segments) || !segments.length) throw new RenderError('bad-input', 'join needs at least one segment');
  if (maxVideoKbps !== null && !(Number.isInteger(maxVideoKbps) && maxVideoKbps > 0)) throw new RenderError('bad-input', `maxVideoKbps must be null or a whole number of kilobits per second, not ${maxVideoKbps}`);
  if (!out || !/\.mp4$/.test(out)) throw new RenderError('bad-input', `out must be a .mp4 path, not ${out}`);
  const audios = [].concat(audio || []);
  if (!audios.length) throw new RenderError('audio', 'join needs the audio: the voiceover, and any sounds to mix with it');
  for (const a of audios) if (!fs.existsSync(a)) throw new RenderError('audio', `the audio file ${a} does not exist`);

  // every segment has a record, and every record agrees on how the film was drawn and encoded
  const segs = segments.map((s) => ({ file: path.resolve(s), rec: readRecord(s) }));
  for (const s of segs) if (s.rec.kind !== 'segment' || s.rec.version !== 3) throw new RenderError('join-mismatch', `${path.basename(s.file)}'s record is not a version-3 segment record; render it again`);
  // drawn in this image: the join runs where the chunks were drawn (one film, one kind of machine), and a record
  // claiming another image (or a made-up one) is refused
  const own = imageIdentity();
  for (const s of segs) if (s.rec.image !== own) throw new RenderError('join-mismatch', `${path.basename(s.file)} says it was drawn in image "${s.rec.image}", not this one ("${own}"); chunks are joined where they were drawn`);
  // the record shows every check its plan requires, each passed: the keyframe grid and the tail; in full mode the
  // sampled and the random frames (from its recorded seed) and the order check over every frame; in sampled mode
  // the sampled check's frames (from its recorded seed). A record with no mode is a full-mode one (older records)
  for (const s of segs) {
    const r = s.rec, plan = r.timeCheckPlan || {}, full = (plan.mode ?? 'full') === 'full';
    if (!full && plan.mode !== 'sampled') throw new RenderError('join-mismatch', `${path.basename(s.file)}'s record names an unknown time-check mode; render it again`);
    const need = full
      ? [...checkedFrames(r.first, r.count, plan.sampled, r.gop, r.filmFrames).frames, ...randomFrames(r.first, r.count, r.gop, plan.random, plan.seed || '0')]
      : [...checkedFrames(r.first, r.count, 0, r.gop, r.filmFrames).frames, ...sampledFrames(r.first, r.count, r.gop, Number.isInteger(plan.samples) && plan.samples >= 2 ? plan.samples : Infinity, plan.seed || '0')];
    const done = new Map((r.timeCheck || []).map((x) => [x.frame, x.differing]));
    const missing = [...new Set(need)].filter((n) => done.get(n) !== 0);
    // the order pass at the segment's own size (full mode); a draft compared with full size at the frames its seed names
    const order = r.orderCheck, draft = r.draftCheck;
    const orderOk = full ? !!order && order.frames === r.count && order.differing === 0 && order.scale === r.scale && order.stride >= 1 : true;
    const draftFrames = r.scale < 1 ? draftMatchFrames(r.first, r.count, config().DRAFT_MATCH_FRAMES, plan.seed || '0') : [];
    const draftOk = r.scale >= 1 || (draft && Array.isArray(draft.frames) && JSON.stringify(draft.frames.map((x) => x.frame)) === JSON.stringify(draftFrames));
    if (missing.length || !orderOk || !draftOk) {
      throw new RenderError('join-mismatch', `${path.basename(s.file)}'s record does not show the time checks its plan requires${missing.length ? ` (frames ${missing.join(', ')})` : ''}; render it again`);
    }
  }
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
  // on the keyframe grid, with the chunk sizes plan() allows: every chunk starts on a keyframe of the one-piece
  // encode, and every chunk but the last has the same size (REQ-TECH-34)
  const { gop } = first.rec;
  for (const s of segs) if (s.rec.first % gop !== 0) throw new RenderError('join-gap', `${path.basename(s.file)} starts at frame ${s.rec.first}, which is not on the keyframe grid (every ${gop} frames): joined, it would not match the film drawn in one piece`);
  for (const s of segs.slice(0, -1)) if (s.rec.count !== segs[0].rec.count) throw new RenderError('join-gap', `the chunks are not the sizes plan() makes: ${segs.map((x) => x.rec.count).join(' + ')} (every chunk but the last must have the same size)`);
  // each chunk's last-drawn frame after it (its tail) is the next chunk's first frame, drawn fresh by another browser
  for (let i = 0; i + 1 < segs.length; i++) {
    const t = segs[i].rec.tail, h = segs[i + 1].rec.head;
    if (!t || t.frame !== h.frame || t.png !== h.png || t.decoded !== h.decoded) throw new RenderError('time-dependence', `frame ${h.frame}, drawn first by ${path.basename(segs[i + 1].file)}, differs from the same frame drawn after the frames of ${path.basename(segs[i].file)}: the film's frames do not depend only on their time, so the join would differ from the film drawn in one piece`);
  }
  const frames = segs.reduce((n, s) => n + s.rec.count, 0);
  if (expectFrames !== null && frames !== expectFrames) throw new RenderError('join-gap', `the segments hold frames ${segs[0].rec.first} to ${segs[0].rec.first + frames - 1}, not the ${expectFrames} frames of the film`);
  const { fps } = first.rec;
  const seconds = frames / fps;
  if (lengthBounds && (seconds < lengthBounds.min || seconds > lengthBounds.max)) {
    throw new RenderError('length', `the film is ${seconds.toFixed(3)} s long; it must be between ${lengthBounds.min} and ${lengthBounds.max} s (MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS)`);
  }
  // each file is the one its record was written for (its bytes' hash), decodes cleanly, and holds what its
  // record says, as one video stream and no audio, with the same parameter sets
  // (SPS and PPS, the stream's extradata) as every other: the join copies the coded pictures as they are
  let params = null;
  for (const s of segs) {
    if (sha256File(s.file) !== s.rec.sha256) throw new RenderError('join-mismatch', `${path.basename(s.file)} is not the file its record was written for (its bytes' hash differs): it was changed, damaged or swapped`);
    const bad = await decodeProblems(s.file);
    if (bad) throw new RenderError('join-mismatch', `${path.basename(s.file)} does not decode cleanly: ${bad}`);
    // the file's own first picture, decoded here, is the one its record and the previous chunk's tail name: a
    // record moved onto other frames (even with its hash recomputed) does not match the pictures
    if ((await firstFrameMd5(s.file)) !== s.rec.head.decoded) throw new RenderError('join-mismatch', `${path.basename(s.file)}'s first picture is not frame ${s.rec.head.frame} as its record says: the record was moved onto other frames`);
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

    // 1b. REQ-TECH-95: a final's pictures encoded once more, at constant quality under the bitrate cap. The joined
    //     file above is what REQ-TECH-34 compares with the film in one piece; this pass is the delivered file's.
    let pictures = video, cap = null;
    if (maxVideoKbps !== null) {
      const c = config(), capped = path.join(work, 'capped.mp4');
      const args = cappedEncodeSettings({ fps, crf: c.ENCODE_QP, threads: c.ENCODE_THREADS, maxKbps: maxVideoKbps });
      await run('ffmpeg', ['-v', 'error', '-y', '-i', video, '-map', '0:v:0', ...args, '-f', 'mp4', capped]);
      const cj = await probe(capped);
      const cv = cj.streams.filter((x) => x.codec_type === 'video');
      if (cv.length !== 1 || Number(cv[0].nb_read_frames) !== frames) throw new RenderError('encode', `the capped encode holds ${cv.map((x) => x.nb_read_frames).join(', ') || 'no'} frames, not ${frames}`);
      pictures = capped;
      cap = { maxKbps: maxVideoKbps, bufsizeKbits: maxVideoKbps, crf: c.ENCODE_QP, ffmpeg: ffmpegVersion(), args, videoBytesBefore: fs.statSync(video).size, videoBytesAfter: fs.statSync(capped).size };
    }

    // 2. the audio, mixed into one track, encoded once, attached, and padded with silence to the picture's
    //    length. How its start meets the AAC encoder's AAC_PRIMING silent samples is AUDIO_START (decision 42,
    //    for Yesh and Jack; worker/config.mjs):
    //    trim-priming-silent-start (as built): no edit lists (Instagram and YouTube ask for none:
    //      docs/evidence/platform-upload-limits.md), so nothing trims the priming; the audio is advanced by it
    //      instead: every sample from 21.3 ms on is on time, the voice's first 21.3 ms are not heard.
    //    late-21ms: no edit lists and nothing advanced: nothing lost, the whole voice 21.3 ms late.
    //    edit-list: the priming trimmed by an edit list (ffmpeg's default MP4), and the pictures' B-frame delay
    //      by another: on time and nothing lost where edit lists are honoured.
    //    Without edit lists the pictures keep their timing with negative composition offsets, so both streams
    //    start at 0.
    const mode = config().AUDIO_START, noEditList = mode !== 'edit-list';
    const N = Math.round(seconds * 48000), body = mode === 'edit-list' ? N : N - AAC_PRIMING;
    const inputs = audios.flatMap((a) => ['-i', path.resolve(a)]);
    const norm = audios.map((_, i) => `[${i + 1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    const mixed = audios.length === 1 ? '[a0]' : `${audios.map((_, i) => `[a${i}]`).join('')}amix=inputs=${audios.length}:normalize=0:duration=longest[m];[m]`;
    const advance = mode === 'trim-priming-silent-start' ? `atrim=start_sample=${AAC_PRIMING},asetpts=PTS-STARTPTS,` : '';
    const filter = [...norm, `${mixed}${advance}apad=whole_len=${body},atrim=end_sample=${body}[aout]`].join(';');
    // decode times rewritten to an even sequence two frames behind (the encoder's B-frame delay): a chunk too
    // short to hold B-frames (one or two frames) starts without that delay, which left a jump in the joined
    // decode times and, with no edit list to hide it, made the track longer than its frames. Presentation times
    // (when each picture is shown) are not touched.
    const d = 15360 / fps;
    await run('ffmpeg', ['-v', 'error', '-y', '-i', pictures, ...inputs, '-filter_complex', filter,
      '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-bsf:v', `setts=pts=PTS:dts=N*${d}-${2 * d}`, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      ...(noEditList ? ['-use_editlist', '0', '-movflags', '+faststart+negative_cts_offsets'] : ['-movflags', '+faststart']), '-f', 'mp4', partial]);

    // 3. check what was written
    const j = await probe(partial);
    const v = j.streams.filter((x) => x.codec_type === 'video'), a = j.streams.filter((x) => x.codec_type === 'audio');
    if (v.length !== 1 || a.length !== 1) throw new RenderError('encode', `the film should hold one video and one audio stream; it holds ${j.streams.map((s) => s.codec_type).join(', ')}`);
    if (Number(v[0].nb_read_frames) !== frames) throw new RenderError('encode', `the joined film holds ${v[0].nb_read_frames} frames, not ${frames}`);
    const aSec = Number(a[0].duration), vSec = Number(v[0].duration);
    if (!(Math.abs(aSec - vSec) <= 1 / fps)) throw new RenderError('encode', `the audio (${aSec} s) and the picture (${vSec} s) differ by more than one frame`);
    if (Number(v[0].start_time) !== 0 || Number(a[0].start_time) !== 0) throw new RenderError('encode', `the picture starts at ${v[0].start_time} s and the audio at ${a[0].start_time} s; both must start at 0`);
    const elst = editLists(partial);
    if (noEditList && elst) throw new RenderError('encode', `the film has ${elst} edit lists; it must have none`);
    const boxes = topLevelBoxes(partial).map((b) => b.type);
    if (!(boxes.indexOf('moov') >= 0 && boxes.indexOf('moov') < boxes.indexOf('mdat'))) throw new RenderError('encode', `the index (moov) is not before the media (mdat): ${boxes.join(' ')}`);
    fs.renameSync(partial, outAbs);

    const rec = {
      kind: 'film', version: 1, film: first.rec.film, filmHash: first.rec.filmHash, frames, fps, width: first.rec.width, height: first.rec.height,
      seconds, audioSeconds: aSec, videoSeconds: vSec,
      renderer: first.rec.renderer, browser: first.rec.browser, mode: first.rec.mode, image: first.rec.image, encoder: first.rec.encoder,
      segments: segs.map((s) => ({ file: path.basename(s.file), first: s.rec.first, count: s.rec.count })),
      audio: audios.map((x) => path.basename(x)), audioStart: mode, audioAdvanceSamples: mode === 'trim-priming-silent-start' ? AAC_PRIMING : 0,
      // REQ-TECH-95: the final's capped encode (null: the joined pictures as they are, as for every draft)
      videoCap: cap, bytes: fs.statSync(outAbs).size,
      sha256: sha256File(outAbs), file: path.basename(outAbs), ...extra,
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
    return join({ segments: a._, audio: a.audio, out: a.out, lengthBounds: bounds, maxVideoKbps: a.maxVideoKbps !== undefined ? Number(a.maxVideoKbps) : null });
  });
}
