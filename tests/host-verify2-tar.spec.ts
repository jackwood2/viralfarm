// Verifier phase 3 for the sandbox (2026-12-04), second verification of lib/host: the streamed copy-out reader
// (StrictTarStream, fix round 1cd7775) fed crafted archives, as a container running hostile code or a hosted
// service could hand back. No Docker. Every archive here is built by hand, header by header.
// FAULT tests fail now, for the reason in their names. See docs/verification/render-host-pipeline-phase3-2026-12-04.md.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StrictTarStream, unpackTarStrict, openSafeFile, saveFiles, HostError, type CopyOutLimits } from '../lib/host';

const BLOCK = 512;

/** One raw tar header. `size` may be a number (written in octal) or raw text for the size field. */
function hdr(name: string, o: { size?: number | string; type?: string; prefix?: string; magic?: string; badSum?: boolean; binarySize?: boolean } = {}): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  const size = o.size ?? 0;
  if (o.binarySize) { h[124] = 0x80; h.writeUInt32BE(0, 128); h.writeUInt32BE(16, 132); }
  else h.write(typeof size === 'number' ? size.toString(8).padStart(11, '0') + '\0' : size, 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(' ', 148, 156);
  h.write(o.type ?? '0', 156, 1, 'ascii');
  h.write(o.magic ?? 'ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  if (o.prefix) h.write(o.prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write((o.badSum ? sum + 1 : sum).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}
const pad = (n: number) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);
const file = (name: string, data: Buffer | string, o: Parameters<typeof hdr>[1] = {}) => { const d = Buffer.from(data); return Buffer.concat([hdr(name, { size: d.length, ...o }), d, pad(d.length)]); };
function paxRec(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let n = body.length + 1;
  while (String(n).length + body.length !== n) n = String(n).length + body.length;
  return `${n}${body}`;
}
const pax = (recs: [string, string][], type = 'x') => { const d = Buffer.from(recs.map(([k, v]) => paxRec(k, v)).join('')); return Buffer.concat([hdr('PaxHeader', { size: d.length, type }), d, pad(d.length)]); };
const END = Buffer.alloc(BLOCK * 2);

const LIMITS: CopyOutLimits = { maxTotalBytes: 1 << 20, maxFileBytes: 1 << 19, maxFiles: 100, maxNameBytes: 1 << 16 };
/** Feeds `archive` to the streaming reader in pieces of `piece` bytes; returns the files or the error code. */
function read(archive: Buffer, piece = archive.length, limits = LIMITS): { files?: Map<string, Buffer>; code?: string; message?: string } {
  const files = new Map<string, Buffer>();
  const s = new StrictTarStream(limits, (name, size) => {
    const parts: Buffer[] = [];
    return { write: (c) => parts.push(Buffer.from(c)), end: () => { const b = Buffer.concat(parts); if (b.length !== size) throw new Error(`sink got ${b.length} of ${size}`); files.set(name, b); } };
  });
  try {
    for (let i = 0; i < archive.length; i += piece) s.push(archive.subarray(i, i + piece));
    s.finish();
    return { files };
  } catch (e: any) {
    return { code: e instanceof HostError ? e.code : 'other', message: e.message };
  }
}

describe('host-verify2: the streamed copy-out reader against crafted archives (REQ-TECH-41)', () => {
  it('coverage: a plain archive reads the same whole and one byte at a time', () => {
    const a = Buffer.concat([hdr('dir/', { type: '5' }), file('dir/a.txt', 'hello'), file('b.bin', Buffer.alloc(1000, 7)), END]);
    const whole = read(a), bytewise = read(a, 1), odd = read(a, 333);
    expect(whole.files?.get('dir/a.txt')?.toString()).toBe('hello');
    expect(whole.files?.get('b.bin')?.length).toBe(1000);
    for (const r of [bytewise, odd]) expect([...r.files!.entries()].map(([k, v]) => [k, v.toString('hex')])).toEqual([...whole.files!.entries()].map(([k, v]) => [k, v.toString('hex')]));
  });

  it('coverage: links, devices and pipes of every kind are refused, also behind a pax or GNU long name', () => {
    for (const t of ['1', '2', '3', '4', '6', '7', 'K', 'S', 'V', 'M', 'D']) expect(read(Buffer.concat([hdr('x', { type: t }), END])).code, `type ${t}`).toBe('copy-out-refused');
    expect(read(Buffer.concat([pax([['linkpath', '/etc/passwd']]), hdr('x', { type: '0' }), END])).code).toBe('copy-out-refused');
    const gnuL = Buffer.from('safe-looking\0');
    expect(read(Buffer.concat([hdr('././@LongLink', { type: 'L', size: gnuL.length }), gnuL, pad(gnuL.length), hdr('x', { type: '2' }), END])).code).toBe('copy-out-refused');
  });

  it('coverage: a name that climbs out, is absolute, or hides ".." in a pax path, a GNU long name or the ustar prefix is refused', () => {
    const cases: [string, Buffer][] = [
      ['plain ..', Buffer.concat([file('../x', 'a'), END])],
      ['absolute', Buffer.concat([file('/etc/x', 'a'), END])],
      ['pax path', Buffer.concat([pax([['path', 'ok/../../x']]), file('ok', 'a'), END])],
      ['GNU long name', (() => { const n = Buffer.from('a/../../x\0'); return Buffer.concat([hdr('././@LongLink', { type: 'L', size: n.length }), n, pad(n.length), file('ok', 'a'), END]); })()],
      ['ustar prefix', Buffer.concat([file('x', 'a', { prefix: '..' }), END])],
      ['backslash', Buffer.concat([file('a\\..\\x', 'a'), END])],
    ];
    for (const [what, a] of cases) expect(read(a).code, what).toBe('copy-out-refused');
  });

  it('coverage: declared sizes are what the limits are checked against, before any byte is read: a pax size that lies upward is stopped at its header', () => {
    // the header says 0 bytes (under every limit); the pax record says a terabyte
    const a = Buffer.concat([pax([['size', String(1e12)]]), hdr('big', { size: 0 }), END]);
    expect(read(a).code).toBe('copy-out-too-large');
    // the header says too much, the pax record says 5: the pax size wins (POSIX), 5 bytes read, nothing more
    const b = Buffer.concat([pax([['size', '5']]), hdr('small', { size: 1 << 30 }), Buffer.from('12345'), pad(5), END]);
    expect(read(b).files?.get('small')?.toString()).toBe('12345');
    // a binary (base-256) size field is refused
    expect(read(Buffer.concat([hdr('b', { binarySize: true }), END])).code).toBe('copy-out-refused');
    // a size field that is not octal is refused
    expect(read(Buffer.concat([hdr('b', { size: '12 34\0' }), END])).code).toBe('copy-out-refused');
  });

  it('coverage: a cut stream is never a complete copy: inside a header, inside data, inside padding, before the end marker', () => {
    const a = Buffer.concat([file('a', 'hello world'), file('b', Buffer.alloc(700, 1)), END]);
    for (const cut of [100, BLOCK + 5, BLOCK + 11 + 3, 2 * BLOCK + BLOCK + 100, a.length - 2 * BLOCK]) {
      expect(read(a.subarray(0, cut)).code, `cut at ${cut}`).toBe('copy-out-refused');
    }
  });

  it('coverage: a bad checksum, a duplicate name and a name that is both a file and a folder are refused', () => {
    expect(read(Buffer.concat([hdr('a', { badSum: true }), END])).code).toBe('copy-out-refused');
    expect(read(Buffer.concat([file('a', '1'), file('./a', '2'), END])).code).toBe('copy-out-refused');
    expect(read(Buffer.concat([file('a', '1'), file('a/b', '2'), END])).code).toBe('copy-out-refused');
    expect(read(Buffer.concat([file('a/b', '1'), file('a', '2'), END])).code).toBe('copy-out-refused');
  });

  it('coverage: a flood of metadata (many pax records, each under 1 MiB) is stopped by the stream\'s byte limit', () => {
    const one = pax([['comment', 'x'.repeat(900_000)]]);
    const small: CopyOutLimits = { maxTotalBytes: 1024, maxFileBytes: 1024, maxFiles: 2, maxNameBytes: 1024 };
    const parts: Buffer[] = [];
    for (let i = 0; i < 80; i++) parts.push(one);               // 72 MB of metadata, no file
    const r = read(Buffer.concat([...parts, END]), 1 << 20, small);
    expect(r.code).toBe('copy-out-too-large');
  });

  it('coverage: a pax header left dangling (followed by the end marker) applies to nothing', () => {
    const r = read(Buffer.concat([pax([['path', '../../x']]), END]));
    expect(r.files?.size).toBe(0);
  });

  it('measured: a GNU-format header (magic "ustar  ") has no prefix field; its access-time bytes are read as a prefix and the name changes', () => {
    // GNU tar's old format keeps atime and ctime at bytes 345..368, where ustar keeps the prefix. Not reachable
    // through copy-out (the container's tar writes --format=posix), so recorded, not failed.
    const h = hdr('name.txt', { size: 1, magic: 'ustar ', prefix: '15112345670' });
    const r = read(Buffer.concat([h, Buffer.from('a'), pad(1), END]));
    console.log(`host-verify2 GNU header: ${JSON.stringify([...(r.files?.keys() ?? [])])} ${r.code ?? ''}`);
    expect(r.files?.has('15112345670/name.txt')).toBe(true);
  });
});

describe('host-verify2: saving copied-out files on the control plane\'s side', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-v3-')); dirs.push(d); return d; };

  /** True if the folder's file system treats "A" and "a" as one name (macOS's default, APFS). */
  function caseInsensitive(dir: string): boolean {
    fs.writeFileSync(path.join(dir, 'Probe'), 'x');
    const r = fs.existsSync(path.join(dir, 'probe'));
    fs.rmSync(path.join(dir, 'Probe'));
    return r;
  }

  it('FAULT (low; a control plane on a case-insensitive disk only): two names the reader accepts as different, "Film.js" and "film.js", land on one file; the result reports both with their own hashes', () => {
    const dest = tmp();
    if (!caseInsensitive(dest)) { console.log('host-verify2: this disk tells "A" from "a"; the fault does not arise here'); return; }
    const a = Buffer.concat([file('Film.js', 'first'), file('film.js', 'second'), END]);
    // the reader accepts both (they are different names)
    const files = unpackTarStrict(a);
    expect(files.size).toBe(2);
    // copyOutTo writes each through openSafeFile as it streams, as lib/host/docker.ts does
    for (const [n, d] of files) { const fd = openSafeFile(dest, n); try { fs.writeSync(fd, d); } finally { fs.closeSync(fd); } }
    const left = fs.readdirSync(dest);
    console.log(`host-verify2 case clash: wrote ${[...files.keys()].join(', ')}; the folder holds ${left.join(', ')}, "${fs.readFileSync(path.join(dest, left[0]), 'utf8')}"`);
    // what should hold: either the second name is refused, or both files exist with their own bytes
    expect(left.length, 'two files copied out, one file saved: the first was silently overwritten').toBe(2);
  });

  it('coverage: saveFiles never writes through a link already in the destination', () => {
    const dest = tmp(), outside = tmp();
    fs.symlinkSync(outside, path.join(dest, 'sub'));
    expect(() => saveFiles(dest, new Map([['sub/x', Buffer.from('a')]]))).toThrow(/not a real folder/);
    fs.symlinkSync(path.join(outside, 'target'), path.join(dest, 'f'));
    expect(() => saveFiles(dest, new Map([['f', Buffer.from('a')]]))).toThrow();
    expect(fs.existsSync(path.join(outside, 'target'))).toBe(false);
  });
});
