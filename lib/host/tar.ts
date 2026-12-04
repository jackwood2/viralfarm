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
 * Reads a tar archive made from a work folder. Returns its regular files by safe relative name. Throws
 * `copy-out-refused` on anything that is not a regular file or a folder, or on an unsafe name, and
 * `copy-out-too-large` if the files hold more than `maxBytes`.
 */
export function unpackTarStrict(archive: Buffer, maxBytes = Number.MAX_SAFE_INTEGER): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let off = 0, total = 0;
  let nextName: string | null = null, nextSize: number | null = null;
  while (off + BLOCK <= archive.length) {
    const h = archive.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== readOctal(h, 148, 8)) throw new HostError('copy-out-refused', `a tar header's checksum is wrong at byte ${off}`);
    const type = String.fromCharCode(h[156] || 0x30);
    let size = readOctal(h, 124, 12);
    const magic = h.subarray(257, 263).toString('ascii');
    const prefix = magic.startsWith('ustar') ? cstr(h, 345, 155) : '';
    let name = (prefix ? prefix + '/' : '') + cstr(h, 0, 100);
    const dataStart = off + BLOCK;
    if (type === 'x' || type === 'g' || type === 'L') {
      if (dataStart + size > archive.length) throw new HostError('copy-out-refused', 'the archive ends inside a header');
      const data = archive.subarray(dataStart, dataStart + size);
      if (type === 'x') {
        const pax = parsePax(data);
        if ('linkpath' in pax) throw new HostError('copy-out-refused', `${JSON.stringify(pax.path ?? name)} is a link; nothing was copied out`);
        if ('path' in pax) nextName = pax.path;
        if ('size' in pax) {
          if (!/^\d+$/.test(pax.size)) throw new HostError('copy-out-refused', 'a bad pax size');
          nextSize = Number(pax.size);
        }
      } else if (type === 'L') {
        nextName = data.toString('utf8').replace(/\0+$/, '');
      } // 'g': global settings; nothing in them changes what is accepted
      off = dataStart + size + ((BLOCK - (size % BLOCK)) % BLOCK);
      continue;
    }
    if (nextName !== null) name = nextName;
    if (nextSize !== null) size = nextSize;
    nextName = null; nextSize = null;
    if (type !== '0' && type !== '5') {
      throw new HostError('copy-out-refused', `${JSON.stringify(name)} is ${TYPE_NAMES[type] ?? `of tar type "${type}"`}; only regular files and folders are copied out, so nothing was`);
    }
    const safe = safeRelativeName(name);
    if (type === '5') {
      if (size !== 0) throw new HostError('copy-out-refused', `the folder ${JSON.stringify(name)} has a size`);
      off = dataStart;
      continue;
    }
    if (!safe) throw new HostError('copy-out-refused', 'a file with an empty name');
    if (dataStart + size > archive.length) throw new HostError('copy-out-refused', `the archive ends inside ${JSON.stringify(safe)}`);
    total += size;
    if (total > maxBytes) throw new HostError('copy-out-too-large', `the work folder holds more than ${maxBytes} bytes`);
    if (files.has(safe)) throw new HostError('copy-out-refused', `${JSON.stringify(safe)} appears twice in the archive`);
    files.set(safe, Buffer.from(archive.subarray(dataStart, dataStart + size)));
    off = dataStart + size + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  // a file under a name that another entry uses as a folder cannot both be real
  for (const name of files.keys()) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (files.has(parts.slice(0, i).join('/'))) throw new HostError('copy-out-refused', `${JSON.stringify(parts.slice(0, i).join('/'))} is both a file and a folder`);
    }
  }
  return files;
}
