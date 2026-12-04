// Pictures and videos the control plane handles itself: reading a picture's size from its header,
// reducing a reference picture to at most REFERENCE_MAX_PIXELS (REQ-PROD-69), taking the frame at a marked
// time out of a video (REQ-PROD-67), and recognising an mp4 (REQ-TECH-74).
//
// The reducing and the frame-taking are interfaces. The implementations here run the `ffmpeg` program on the
// control plane's machine (a stand-in: the deployed control plane may do it elsewhere). The size check never
// trusts them: a reduced picture's size is read again from its own header.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProjectsError } from './errors';

const run = promisify(execFile);

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';
export interface ImageInfo {
  format: ImageFormat;
  width: number;
  height: number;
}

/** The format and size of a picture, from its header only; null if it is not a PNG, JPEG, GIF or WebP. */
export function imageInfo(b: Buffer): ImageInfo | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('ascii', 12, 16) === 'IHDR') {
    return ok('png', b.readUInt32BE(16), b.readUInt32BE(20));
  }
  if (b.length >= 10 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a')) {
    return ok('gif', b.readUInt16LE(6), b.readUInt16LE(8));
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && b.length >= 30) return ok('webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
      const v = b.readUInt32LE(21);
      return ok('webp', (v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8X') return ok('webp', b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (sof) return ok('jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
      if (marker === 0xd9 || marker === 0xda) return null;
      i += 2 + len;
    }
    return null;
  }
  return null;
}

/**
 * The most pixels a picture may DECLARE to be decoded at all on the control plane (a decompression bomb, a small file
 * declaring a huge picture, is refused before ffmpeg sees it; ffmpeg is also told this bound). 50 million pixels is
 * about 200 MB decoded: above any phone camera's ordinary output (12 to 50 MP). An engineering bound, not a product
 * setting: REFERENCE_MAX_PIXELS is what is kept.
 */
export const MAX_DECODE_PIXELS = 50_000_000;

/**
 * Why the bytes are not one well-formed picture of the format their header names, or null. Checked before decoding and
 * whatever the size: PNG chunks each with a correct CRC, IHDR first, an IDAT, IEND last and nothing after; a JPEG ending
 * at its end-of-image marker; a GIF ending at its trailer; a WebP whose RIFF length is the file's. (P3: a header followed
 * by anything at all is not a picture.)
 */
export function pictureStructureFault(b: Buffer, format: ImageFormat): string | null {
  if (format === 'png') {
    let pos = 8;
    let first = true;
    let idat = false;
    for (;;) {
      if (pos + 12 > b.length) return 'a PNG cut short (no IEND)';
      const len = b.readUInt32BE(pos);
      const type = b.toString('latin1', pos + 4, pos + 8);
      if (len > 0x7fffffff || pos + 12 + len > b.length) return `a PNG chunk (${JSON.stringify(type)}) longer than the file`;
      const crc = zlib.crc32(b.subarray(pos + 4, pos + 8 + len)) >>> 0;
      if (crc !== b.readUInt32BE(pos + 8 + len)) return `a PNG chunk (${JSON.stringify(type)}) whose check sum is wrong`;
      if (first && (type !== 'IHDR' || len !== 13)) return 'a PNG that does not start with its header chunk';
      first = false;
      if (type === 'IDAT') idat = true;
      pos += 12 + len;
      if (type === 'IEND') {
        if (!idat) return 'a PNG with no picture data';
        return pos === b.length ? null : 'bytes after the end of the PNG';
      }
    }
  }
  if (format === 'jpeg') return b.length >= 4 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9 ? null : 'a JPEG that does not end at its end-of-image marker';
  if (format === 'gif') return b[b.length - 1] === 0x3b ? null : 'a GIF that does not end at its trailer';
  const riff = b.readUInt32LE(4) + 8;
  return riff === b.length || riff + 1 === b.length ? null : 'a WebP whose length is not its RIFF length';
}

function ok(format: ImageFormat, width: number, height: number): ImageInfo | null {
  return width >= 1 && height >= 1 ? { format, width, height } : null;
}

/** The largest size with the picture's proportions and at most maxPixels pixels (never larger than it was). */
export function fitWithin(width: number, height: number, maxPixels: number): { width: number; height: number } {
  if (width * height <= maxPixels) return { width, height };
  const s = Math.sqrt(maxPixels / (width * height));
  let w = Math.max(1, Math.floor(width * s));
  let h = Math.max(1, Math.floor(height * s));
  while (w * h > maxPixels) {
    if (w >= h && w > 1) w--;
    else if (h > 1) h--;
    else break;
  }
  return { width: w, height: h };
}

export interface ImageShrinker {
  /** Writes `input` reduced to exactly width × height to `output`, in `format`. */
  shrink(input: string, output: string, size: { width: number; height: number }, format: 'png' | 'jpeg'): Promise<void>;
}

export interface FrameExtractor {
  /** Writes the frame shown at `seconds` in the video to `output` as a PNG. */
  frameAt(video: string, seconds: number, output: string): Promise<void>;
}

/** Runs ffmpeg on this machine. Arguments are passed as a list, never through a shell. */
export class FfmpegMedia implements ImageShrinker, FrameExtractor {
  constructor(private readonly ffmpeg = 'ffmpeg') {}

  async shrink(input: string, output: string, size: { width: number; height: number }, format: 'png' | 'jpeg'): Promise<void> {
    // -max_pixels: the decoder refuses a picture larger than MAX_DECODE_PIXELS (whatever its header said).
    const args = ['-v', 'error', '-nostdin', '-y', '-max_pixels', String(MAX_DECODE_PIXELS), '-i', input, '-vf', `scale=${size.width}:${size.height}:flags=area`, '-frames:v', '1'];
    if (format === 'jpeg') args.push('-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg');
    else args.push('-f', 'image2', '-c:v', 'png');
    await run(this.ffmpeg, [...args, output], { timeout: 60_000 });
  }

  async frameAt(video: string, seconds: number, output: string): Promise<void> {
    // -ss after -i: decode up to the time, so the frame is the one shown at that time, not the nearest key frame.
    await run(this.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', video, '-ss', seconds.toFixed(3), '-frames:v', '1', '-f', 'image2', '-c:v', 'png', output], { timeout: 60_000 });
    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new ProjectsError(`no frame at ${seconds} s in the video`, 'invalid');
    }
  }
}

/** True when the file starts like an ISO media file (an mp4): a box of type `ftyp` first. */
export function looksLikeMp4(fd: number): boolean {
  const head = Buffer.alloc(12);
  const n = fs.readSync(fd, head, 0, 12, 0);
  return n === 12 && head.toString('ascii', 4, 8) === 'ftyp' && head.readUInt32BE(0) >= 8;
}
