// Where a project's files are kept (REQ-PROD-69, REQ-TECH-74): a small object-storage interface. The
// local-folder implementation below is for tests and this machine; Supabase Storage is one more
// implementation later. The agent never holds a ProjectStore: only the control plane writes to it.
//
// A key is a relative path of plain parts, e.g. `projects/<project id>/video/<file id>.mp4`.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface ProjectStore {
  /** Writes the object, whole or not at all (a reader never sees half of it). Overwrites. */
  put(key: string, source: { path: string } | { bytes: Buffer }): Promise<void>;
  /** The object's bytes; throws if there is none. */
  get(key: string): Promise<Buffer>;
  /** Bytes `start` to `end` (both included) of the object; throws if there is none. */
  getRange(key: string, start: number, end: number): Promise<Buffer>;
  /** The object's length in bytes; throws if there is none. */
  size(key: string): Promise<number>;
  /** Copies the object to a local file. */
  getToFile(key: string, dest: string): Promise<void>;
  has(key: string): Promise<boolean>;
  /** Removes the object; removing one that is not there is not an error. */
  delete(key: string): Promise<void>;
  /** Moves an object to another key (whole: a reader sees it at one key or the other). Overwrites. */
  move(from: string, to: string): Promise<void>;
  /** Every key under the prefix (a folder of keys), sorted. */
  list(prefix: string): Promise<string[]>;
}

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Checks a key: relative, plain parts, no climbing out. */
export function assertKey(key: string): string {
  if (typeof key !== 'string' || !key) throw new Error('a storage key must be a non-empty path');
  const parts = key.split('/');
  if (parts.some((p) => !PART.test(p) || p === '..' || p === '.')) throw new Error(`not a storage key: ${JSON.stringify(key)}`);
  return key;
}

export const keys = {
  codeBlob: (projectId: string, sha256: string) => assertKey(`projects/${projectId}/code/${sha256}`),
  voiceBlob: (projectId: string, sha256: string) => assertKey(`projects/${projectId}/voice/${sha256}`),
  video: (projectId: string, fileId: string) => assertKey(`projects/${projectId}/video/${fileId}.mp4`),
  /** P4: where a video is written before it is recorded; moved to `video` in the recording transaction. */
  incomingVideo: (projectId: string, fileId: string) => assertKey(`projects/${projectId}/video/incoming/${fileId}.mp4`),
  /** P1: an undelivered final, kept across a pause. */
  finalRender: (projectId: string, fileId: string) => assertKey(`projects/${projectId}/renders/${fileId}.mp4`),
  reference: (projectId: string, fileId: string, ext: string) => assertKey(`projects/${projectId}/references/${fileId}.${ext}`),
  project: (projectId: string) => assertKey(`projects/${projectId}`),
};

/** A folder on this machine, one file per key. */
export class LocalDirProjectStore implements ProjectStore {
  readonly root: string;
  constructor(root: string) {
    fs.mkdirSync(root, { recursive: true });
    this.root = path.resolve(root);
  }

  private file(key: string): string {
    return path.join(this.root, ...assertKey(key).split('/'));
  }

  async put(key: string, source: { path: string } | { bytes: Buffer }): Promise<void> {
    const dest = this.file(key);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.partial-${randomUUID()}`;
    try {
      if ('bytes' in source) fs.writeFileSync(tmp, source.bytes);
      else fs.copyFileSync(source.path, tmp);
      fs.renameSync(tmp, dest);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  async get(key: string): Promise<Buffer> {
    return fs.readFileSync(this.file(key));
  }

  async getRange(key: string, start: number, end: number): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error(`not a byte range: ${start}-${end}`);
    const fd = fs.openSync(this.file(key), 'r');
    try {
      const buf = Buffer.alloc(end - start + 1);
      let n = 0;
      while (n < buf.length) {
        const r = fs.readSync(fd, buf, n, buf.length - n, start + n);
        if (r === 0) break;
        n += r;
      }
      return buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  async size(key: string): Promise<number> {
    return fs.statSync(this.file(key)).size;
  }

  async getToFile(key: string, dest: string): Promise<void> {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(this.file(key), dest);
  }

  async has(key: string): Promise<boolean> {
    return fs.existsSync(this.file(key));
  }

  async delete(key: string): Promise<void> {
    fs.rmSync(this.file(key), { force: true });
  }

  async move(from: string, to: string): Promise<void> {
    const dest = this.file(to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(this.file(from), dest);
  }

  async list(prefix: string): Promise<string[]> {
    const base = this.file(prefix);
    if (!fs.existsSync(base)) return [];
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const ent of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
        const name = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(name);
        else if (ent.isFile() && !ent.name.includes('.partial-')) out.push(`${prefix}/${name}`);
      }
    };
    walk('');
    return out.sort();
  }
}
