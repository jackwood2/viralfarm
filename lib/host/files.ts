// The control plane's side of copying a job's files (REQ-TECH-41): reading a local folder into a FileSet
// and saving a FileSet that came out of a container into a local folder, without following links either way.
// Names were already checked by the tar reader; they are checked again here because a FileSet may come from
// any host implementation.
import fs from 'node:fs';
import path from 'node:path';
import { safeRelativeName } from './tar';
import { HostError, type FileSet } from './types';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function realDir(dir: string, what: string): string {
  const abs = path.resolve(dir);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) throw new HostError('bad-input', `${what} ${abs} does not exist`);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new HostError('bad-input', `${what} ${abs} is not a real folder`);
  return abs;
}

/** Every regular file under `dir`, by relative name. A link or special file anywhere under it is refused. */
export function readFolder(dir: string): FileSet {
  const root = realDir(dir, 'the folder');
  const out: FileSet = new Map();
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      const st = fs.lstatSync(path.join(root, name));
      if (st.isDirectory()) walk(name);
      else if (st.isFile()) {
        const fd = fs.openSync(path.join(root, name), fs.constants.O_RDONLY | NOFOLLOW);
        try { out.set(safeRelativeName(name), fs.readFileSync(fd)); } finally { fs.closeSync(fd); }
      } else throw new HostError('bad-input', `${name} in ${root} is not a regular file or folder`);
    }
  };
  walk('');
  return out;
}

/**
 * Saves `files` under `dest` (which must be a real folder). Every folder on the way is checked not to be a
 * link before it is entered, and every file is opened with O_NOFOLLOW, so neither a name nor a link already
 * sitting in `dest` can make a write land outside it. Existing regular files are overwritten.
 */
/**
 * Creates (or truncates) `name` under the real folder `root` for writing and returns its descriptor. Every
 * folder on the way is checked not to be a link before it is entered, and the file is opened with
 * O_NOFOLLOW, so neither a name nor a link already sitting in `root` can make a write land outside it.
 */
export function openSafeFile(root: string, raw: string): number {
  const name = safeRelativeName(raw);
  if (!name) throw new HostError('copy-out-refused', 'a file with an empty name');
  const parts = name.split('/');
  let cur = root;
  for (const p of parts.slice(0, -1)) {
    cur = path.join(cur, p);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) fs.mkdirSync(cur, { mode: 0o755 });
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new HostError('copy-out-refused', `${path.relative(root, cur)} in the destination is not a real folder; ${name} was not written`);
  }
  const target = path.join(cur, parts[parts.length - 1]);
  if (!target.startsWith(root + path.sep)) throw new HostError('copy-out-refused', `${name} resolves outside the destination`);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new HostError('copy-out-refused', `${name} in the destination is not a regular file; not overwritten`);
  return fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW, 0o644);
}

/** The destination folder, checked to be a real folder (not a link); its absolute path. */
export function realDestination(dest: string): string {
  return realDir(dest, 'the destination');
}

/** Saves `files` under `dest` (which must be a real folder), never following a link. Existing regular files are overwritten. */
export function saveFiles(dest: string, files: FileSet): string[] {
  const root = realDir(dest, 'the destination');
  const written: string[] = [];
  for (const [raw, data] of files) {
    const fd = openSafeFile(root, raw);
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    written.push(safeRelativeName(raw));
  }
  return written;
}
