// A small tar writer and a strict tar reader, for moving a job's files in and out of its container
// (REQ-TECH-41) without trusting what comes out.
//
// The reader treats the archive as hostile: it was made inside a container running agent-written code (or
// handed back by a hosted service). It accepts regular files and folders only. A symbolic link, a hard link,
// a device, a pipe, or any name that is absolute, has a `..` part, a backslash or a NUL is refused, the whole
// archive with it: a link in the work folder could point at a file on the control plane's side, and a name
// with `..` could write outside the folder the files are saved to.
import crypto from 'node:crypto';
import { HostError } from './types';

const BLOCK = 512;

/** A name relative to the work folder, checked and normalised (no `./`, no trailing `/`). Throws if unsafe. */
export function safeRelativeName(raw: string): string {
  if (typeof raw !== 'string') throw new HostError('copy-out-refused', 'a file name is not text');
  let name = raw;
  while (name.startsWith('./')) name = name.slice(2);
  if (name.endsWith('/')) name = name.replace(/\/+$/, '');
  if (name === '' || name === '.') return '';
  const bad =
    name.startsWith('/') ? 'is absolute'
    : name.includes('\0') ? 'holds a NUL'
    : name.includes('\\') ? 'holds a backslash'
    : name.split('/').some((p) => p === '..') ? 'has a ".." part'
    : name.split('/').some((p) => p === '' || p === '.') ? 'has an empty or "." part'
    : Buffer.byteLength(name) > 4096 ? 'is too long'
    : null;
  if (bad) throw new HostError('copy-out-refused', `the name ${JSON.stringify(raw.slice(0, 200))} ${bad}; nothing was copied out`);
  return name;
}

function octal(buf: Buffer, off: number, len: number, value: number) {
  const s = value.toString(8).padStart(len - 1, '0');
  if (s.length > len - 1) throw new Error(`tar: ${value} does not fit in ${len - 1} octal digits`);
  buf.write(s + '\0', off, len, 'ascii');
}

function header(name: string, size: number, type: string, mode: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8');
  octal(h, 100, 8, mode);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0);
  h.fill(' ', 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

const pad = (n: number) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body);
  let total = len + String(len).length;
  if (String(total).length !== String(len).length) total = len + String(total).length;
  return Buffer.from(`${total}${body}`, 'utf8');
}

/** A tar archive (ustar, with a pax record for long names) of `files`; folders are made implicitly by tar -x. */
export function packTar(files: Map<string, Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [raw, data] of [...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let name: string;
    try { name = safeRelativeName(raw); } catch (e) { throw new HostError('bad-input', `copy-in: ${(e as Error).message.replace(/^\[[a-z-]+\] /, '').replace(/; nothing was copied out$/, '')}`); }
    if (!name) throw new HostError('bad-input', 'an empty file name');
    let short = name;
    if (Buffer.byteLength(name) > 99) {
      const pax = paxRecord('path', name);
      parts.push(header('PaxHeader', pax.length, 'x', 0o644), pax, pad(pax.length));
      short = crypto.createHash('sha256').update(name).digest('hex').slice(0, 64);
    }
    parts.push(header(short, data.length, '0', 0o644), data, pad(data.length));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function readOctal(buf: Buffer, off: number, len: number): number {
  const field = buf.subarray(off, off + len);
  if (field[0] & 0x80) throw new HostError('copy-out-refused', 'a tar header uses a binary number field (a file of 8 GiB or more)');
  const s = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new HostError('copy-out-refused', `a tar header has a bad number "${s}"`);
  return parseInt(s, 8);
}

function cstr(buf: Buffer, off: number, len: number): string {
  const b = buf.subarray(off, off + len);
  const z = b.indexOf(0);
  return (z < 0 ? b : b.subarray(0, z)).toString('utf8');
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) throw new HostError('copy-out-refused', 'a bad pax header');
    const len = Number(data.subarray(i, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) throw new HostError('copy-out-refused', 'a bad pax header length');
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq < 0) throw new HostError('copy-out-refused', 'a bad pax record');
    out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

const TYPE_NAMES: Record<string, string> = { '1': 'a hard link', '2': 'a symbolic link', '3': 'a character device', '4': 'a block device', '6': 'a pipe (FIFO)', '7': 'a contiguous file', K: 'a long link name', S: 'a sparse file', V: 'a volume label', M: 'a multi-volume part', D: 'a GNU dump folder' };

/**
 * What one copy-out may bring back. Every limit is checked against the sizes the archive declares, before
 * the bytes are read, so an entry over a limit stops the stream at its header: a sparse file of 1.9 GB that
 * uses no disk, or a tar bomb, costs the control plane one 512-byte header. Sizes are apparent sizes (what
 * reading the file yields), not disk blocks.
 */
export interface CopyOutLimits {
  /** Most bytes of file content in total. */
  maxTotalBytes: number;
  /** Most bytes in one file. */
  maxFileBytes: number;
  /** Most entries (files and folders). */
  maxFiles: number;
  /** Most bytes of names in total (names are kept to check for duplicates and file/folder clashes). */
  maxNameBytes: number;
}

/** Where one file's bytes go as they arrive. `end` is called once all `size` bytes were written. */
export interface EntrySink {
  write(chunk: Buffer): void;
  end(): void;
}

const META_MAX = 1024 * 1024;

/**
 * A strict tar reader that takes the archive in pieces (as it streams out of the container) and holds at
 * most one header and one metadata record in memory; file bytes are handed to the sink `onFile` returns
 * for that file. Every check of the whole-archive reader applies, and the limits above. Throws HostError
 * from `push` or `finish`; after a throw the stream must be abandoned.
 */
export class StrictTarStream {
  private hdr = Buffer.alloc(BLOCK);
  private hdrFill = 0;
  private state: 'header' | 'data' | 'meta' | 'pad' | 'done' = 'header';
  private remaining = 0;
  private padLeft = 0;
  private sink: EntrySink | null = null;
  private meta: Buffer | null = null;
  private metaFill = 0;
  private metaType = '';
  private metaName = '';
  private nextName: string | null = null;
  private nextSize: number | null = null;
  private files = new Set<string>();
  private dirs = new Set<string>();
  private nameBytes = 0;
  private streamBytes = 0;
  private readonly streamMax: number;
  totalBytes = 0;
  entries = 0;

  constructor(private limits: CopyOutLimits, private onFile: (name: string, size: number) => EntrySink) {
    // headers, pax records and padding on top of the content: generous, but finite
    this.streamMax = limits.maxTotalBytes + limits.maxFiles * 4 * BLOCK + limits.maxNameBytes * 2 + 64 * 1024 * 1024;
  }

  get done(): boolean { return this.state === 'done'; }

  /** The names of the regular files read so far. */
  get fileNames(): ReadonlySet<string> { return this.files; }

  private tooLarge(what: string): never {
    throw new HostError('copy-out-too-large', what);
  }

  push(chunk: Buffer): void {
    this.streamBytes += chunk.length;
    if (this.streamBytes > this.streamMax) this.tooLarge(`the archive is longer than ${this.streamMax} bytes`);
    let i = 0;
    while (i < chunk.length && this.state !== 'done') {
      if (this.state === 'header') {
        const n = Math.min(BLOCK - this.hdrFill, chunk.length - i);
        chunk.copy(this.hdr, this.hdrFill, i, i + n);
        this.hdrFill += n; i += n;
        if (this.hdrFill === BLOCK) { this.hdrFill = 0; this.header(); }
      } else if (this.state === 'data') {
        const n = Math.min(this.remaining, chunk.length - i);
        this.sink!.write(chunk.subarray(i, i + n));
        this.remaining -= n; i += n;
        if (this.remaining === 0) { this.sink!.end(); this.sink = null; this.toPad(); }
      } else if (this.state === 'meta') {
        const n = Math.min(this.remaining, chunk.length - i);
        chunk.copy(this.meta!, this.metaFill, i, i + n);
        this.metaFill += n; this.remaining -= n; i += n;
        if (this.remaining === 0) { this.endMeta(); this.toPad(); }
      } else if (this.state === 'pad') {
        const n = Math.min(this.padLeft, chunk.length - i);
        this.padLeft -= n; i += n;
        if (this.padLeft === 0) this.state = 'header';
      }
    }
  }

  /** Throws if the archive did not end properly (a cut stream is not a complete copy). */
  finish(): void {
    if (this.state !== 'done' && !(this.state === 'header' && this.hdrFill === 0 && this.entries === 0 && this.streamBytes === 0)) {
      throw new HostError('copy-out-refused', 'the archive ended early; nothing was copied out');
    }
  }

  private toPad() {
    const size = this.lastSize;
    this.padLeft = (BLOCK - (size % BLOCK)) % BLOCK;
    this.state = this.padLeft ? 'pad' : 'header';
  }

  private lastSize = 0;

  private header() {
    const h = this.hdr;
    if (h.every((b) => b === 0)) { this.state = 'done'; return; }
    let sum = 0;
    for (let k = 0; k < BLOCK; k++) sum += k >= 148 && k < 156 ? 32 : h[k];
    if (sum !== readOctal(h, 148, 8)) throw new HostError('copy-out-refused', `a tar header's checksum is wrong at byte ${this.streamBytes}`);
    const type = String.fromCharCode(h[156] || 0x30);
    let size = readOctal(h, 124, 12);
    const magic = h.subarray(257, 263).toString('ascii');
    const prefix = magic.startsWith('ustar') ? cstr(h, 345, 155) : '';
    let name = (prefix ? prefix + '/' : '') + cstr(h, 0, 100);
    this.lastSize = size;
    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > META_MAX) throw new HostError('copy-out-refused', `a tar metadata record of ${size} bytes`);
      this.meta = Buffer.alloc(size); this.metaFill = 0; this.metaType = type; this.metaName = name; this.remaining = size;
      if (size === 0) { this.endMeta(); this.toPad(); } else this.state = 'meta';
      return;
    }
    if (this.nextName !== null) name = this.nextName;
    if (this.nextSize !== null) size = this.nextSize;
    this.nextName = null; this.nextSize = null;
    this.lastSize = size;
    if (type !== '0' && type !== '5') {
      throw new HostError('copy-out-refused', `${JSON.stringify(name)} is ${TYPE_NAMES[type] ?? `of tar type "${type}"`}; only regular files and folders are copied out, so nothing was`);
    }
    const safe = safeRelativeName(name);
    this.entries++;
    if (this.entries > this.limits.maxFiles) this.tooLarge(`the work folder holds more than ${this.limits.maxFiles} files and folders`);
    if (type === '5') {
      if (size !== 0) throw new HostError('copy-out-refused', `the folder ${JSON.stringify(name)} has a size`);
      if (safe) this.addName(safe, true);
      this.state = 'header';
      return;
    }
    if (!safe) throw new HostError('copy-out-refused', 'a file with an empty name');
    if (size > this.limits.maxFileBytes) this.tooLarge(`${JSON.stringify(safe)} holds ${size} bytes: more than ${this.limits.maxFileBytes} bytes, the most one file may hold`);
    if (this.totalBytes + size > this.limits.maxTotalBytes) this.tooLarge(`the work folder holds more than ${this.limits.maxTotalBytes} bytes`);
    this.totalBytes += size;
    this.addName(safe, false);
    this.sink = this.onFile(safe, size);
    this.remaining = size;
    if (size === 0) { this.sink.end(); this.sink = null; this.state = 'header'; } else this.state = 'data';
  }

  private addName(name: string, dir: boolean) {
    this.nameBytes += Buffer.byteLength(name);
    if (this.nameBytes > this.limits.maxNameBytes) this.tooLarge(`the work folder's names take more than ${this.limits.maxNameBytes} bytes`);
    if (this.files.has(name)) throw new HostError('copy-out-refused', `${JSON.stringify(name)} appears twice in the archive`);
    if (!dir && this.dirs.has(name)) throw new HostError('copy-out-refused', `${JSON.stringify(name)} is both a file and a folder`);
    const parts = name.split('/');
    for (let k = 1; k < parts.length; k++) {
      const p = parts.slice(0, k).join('/');
      if (this.files.has(p)) throw new HostError('copy-out-refused', `${JSON.stringify(p)} is both a file and a folder`);
      this.dirs.add(p);
    }
    if (dir) {
      if (this.files.has(name)) throw new HostError('copy-out-refused', `${JSON.stringify(name)} is both a file and a folder`);
      this.dirs.add(name);
    } else this.files.add(name);
  }

  private endMeta() {
    const data = this.meta!;
    this.meta = null;
    if (this.metaType === 'x') {
      const pax = parsePax(data);
      if ('linkpath' in pax) throw new HostError('copy-out-refused', `${JSON.stringify(pax.path ?? this.metaName)} is a link; nothing was copied out`);
      if ('path' in pax) this.nextName = pax.path;
      if ('size' in pax) {
        if (!/^\d+$/.test(pax.size)) throw new HostError('copy-out-refused', 'a bad pax size');
        this.nextSize = Number(pax.size);
      }
    } else if (this.metaType === 'L') {
      this.nextName = data.toString('utf8').replace(/\0+$/, '');
    } // 'g': global settings; nothing in them changes what is accepted
  }
}

/** Generous limits for a whole archive already in memory, with a byte cap. */
function wholeLimits(maxBytes: number, limits?: Partial<CopyOutLimits>): CopyOutLimits {
  return { maxTotalBytes: maxBytes, maxFileBytes: maxBytes, maxFiles: Number.MAX_SAFE_INTEGER, maxNameBytes: Number.MAX_SAFE_INTEGER, ...limits };
}

/**
 * Reads a whole tar archive (already in memory) with the streaming reader. Returns its regular files by safe
 * relative name. Throws `copy-out-refused` on anything that is not a regular file or a folder, or on an unsafe
 * name, and `copy-out-too-large` past a limit.
 */
export function unpackTarStrict(archive: Buffer, maxBytes = Number.MAX_SAFE_INTEGER, limits?: Partial<CopyOutLimits>): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const s = new StrictTarStream(wholeLimits(maxBytes, limits), (name, size) => {
    const buf = Buffer.allocUnsafe(size);
    let at = 0;
    return { write: (c) => { c.copy(buf, at); at += c.length; }, end: () => { files.set(name, buf); } };
  });
  s.push(archive);
  if (!s.done) throw new HostError('copy-out-refused', 'the archive ends inside an entry or has no end marker');
  return files;
}
