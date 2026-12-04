// The film's files, inside the turn's workspace and nowhere else. Every path the agent names is relative to the
// workspace; a path that is absolute, has a ".." part, a NUL or a backslash, or passes through a symbolic link (at any
// part, the file itself included) is refused. Reads and writes open the file with O_NOFOLLOW as well, so a link put in
// place between the check and the open is not followed either.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_WRITE_BYTES = 512 * 1024;
export const MAX_READ_BYTES = 256 * 1024;
export const MAX_LIST_ENTRIES = 500;
/** Media our own tools make (REQ-TECH-74: a video file comes only from the render tool). The agent may not write them. */
const TOOL_OUTPUT = /\.(mp4|mov|webm|wav|mp3|m4a|aac|ogg|flac)$/i;

export class WorkspaceError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkspaceError'; }
}

/** What a file system error code means, in words (never the host's path, which Node puts in the message). */
const FS_CODES: Record<string, string> = {
  EISDIR: 'it is a folder, not a file',
  ENOTDIR: 'a part of the path is a file, not a folder',
  ENAMETOOLONG: 'the name is too long',
  ENOENT: 'it does not exist',
  EEXIST: 'it already exists',
  EACCES: 'permission denied',
  EPERM: 'not permitted',
  ELOOP: 'it is a link: links are not followed',
  ENOSPC: 'no space left',
  EMLINK: 'too many links',
  EROFS: 'the folder is read-only',
};

/**
 * R3: a file system error as a WorkspaceError naming only the path the agent gave (relative to the workspace) and the
 * error's code: Node's own message holds the absolute path on the host, which the model must never be told.
 */
export function fsError(e: unknown, name: unknown, what: 'written' | 'read' | 'listed'): WorkspaceError {
  if (e instanceof WorkspaceError) return e;
  const code = (e as NodeJS.ErrnoException)?.code;
  const shown = typeof name === 'string' ? name : String(name);
  return new WorkspaceError(`"${shown}" cannot be ${what}${code ? ` (${code}${FS_CODES[code] ? `: ${FS_CODES[code]}` : ''})` : ''}`);
}

/** Checks a relative name and returns its parts. */
function parts(name: unknown): string[] {
  if (typeof name !== 'string' || name.trim() === '') throw new WorkspaceError('the path is empty');
  if (name.includes('\0')) throw new WorkspaceError(`"${name}" holds a NUL`);
  if (name.includes('\\')) throw new WorkspaceError(`"${name}" holds a backslash: use / between folders`);
  if (name.startsWith('/') || /^[a-z]:/i.test(name)) throw new WorkspaceError(`"${name}" is absolute: paths are relative to the project's folder`);
  const p = name.split('/').filter((x) => x !== '' && x !== '.');
  if (p.some((x) => x === '..')) throw new WorkspaceError(`"${name}" has a ".." part: paths stay inside the project's folder`);
  if (!p.length) throw new WorkspaceError(`"${name}" names the project's folder itself, not a file`);
  return p;
}

/**
 * The absolute path of `name` inside `root`, after checking that no existing part of it (the last included) is a
 * symbolic link and that `root` itself is a real directory. Parts that do not exist yet are allowed (for a write).
 */
export function resolveInside(root: string, name: unknown): string {
  const realRoot = fs.realpathSync(root);
  if (!fs.statSync(realRoot).isDirectory()) throw new WorkspaceError('the workspace is not a folder');
  let cur = realRoot;
  for (const part of parts(name)) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) throw new WorkspaceError(`"${String(name)}" passes through a link: links are not followed`);
  }
  if (cur !== realRoot && !cur.startsWith(realRoot + path.sep)) throw new WorkspaceError(`"${String(name)}" is outside the project's folder`);
  return cur;
}

/** A display name for an absolute path inside the workspace (forward slashes). */
export function relativeName(root: string, abs: string): string {
  return path.relative(fs.realpathSync(root), abs).split(path.sep).join('/');
}

export function writeText(root: string, name: unknown, content: unknown): { path: string; bytes: number } {
  if (typeof content !== 'string') throw new WorkspaceError('content must be text');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_WRITE_BYTES) throw new WorkspaceError(`the file is ${bytes} bytes; the most one write takes is ${MAX_WRITE_BYTES}`);
  const full = resolveInside(root, name);
  if (TOOL_OUTPUT.test(full)) throw new WorkspaceError(`"${String(name)}" is a media file: videos and audio come only from render_draft, render_final and make_voice`);
  try {
    // Make the folders one by one, re-checking each for a link.
    const realRoot = fs.realpathSync(root);
    let cur = realRoot;
    for (const part of path.relative(realRoot, path.dirname(full)).split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      if (fs.existsSync(cur)) {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) throw new WorkspaceError(`"${String(name)}" passes through a link: links are not followed`);
        if (!st.isDirectory()) throw new WorkspaceError(`"${relativeName(root, cur)}" is a file, not a folder`);
      } else fs.mkdirSync(cur);
    }
    const fd = fs.openSync(full, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
    try { fs.writeSync(fd, content); } finally { fs.closeSync(fd); }
  } catch (e) {
    throw fsError(e, name, 'written');
  }
  return { path: relativeName(root, full), bytes };
}

export function readText(root: string, name: unknown): { path: string; text: string } {
  const full = resolveInside(root, name);
  let fd: number;
  try { fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new WorkspaceError(`"${String(name)}" does not exist`);
    if (code === 'ELOOP') throw new WorkspaceError(`"${String(name)}" is a link: links are not followed`);
    throw fsError(e, name, 'read');
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new WorkspaceError(`"${String(name)}" is not a file`);
    if (st.size > MAX_READ_BYTES) throw new WorkspaceError(`"${String(name)}" is ${st.size} bytes; the most read_file returns is ${MAX_READ_BYTES}`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (n === 0) break; off += n; }
    const text = buf.subarray(0, off).toString('utf8');
    if (text.includes('�') || text.includes('\0')) throw new WorkspaceError(`"${String(name)}" is not text`);
    return { path: relativeName(root, full), text };
  } catch (e) {
    throw fsError(e, name, 'read');
  } finally { fs.closeSync(fd); }
}

/** Every file under the workspace (links listed as links, never followed), at most MAX_LIST_ENTRIES. */
export function listFiles(root: string): { entries: { path: string; bytes: number | null; link: boolean }[]; truncated: boolean } {
  try { return listInside(root); } catch (e) { throw fsError(e, '.', 'listed'); }
}

function listInside(root: string): { entries: { path: string; bytes: number | null; link: boolean }[]; truncated: boolean } {
  const realRoot = fs.realpathSync(root);
  const entries: { path: string; bytes: number | null; link: boolean }[] = [];
  const stack = [realRoot];
  let truncated = false;
  while (stack.length) {
    const dir = stack.pop()!;
    for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, d.name);
      if (d.isSymbolicLink()) entries.push({ path: relativeName(root, full), bytes: null, link: true });
      else if (d.isDirectory()) stack.push(full);
      else if (d.isFile()) entries.push({ path: relativeName(root, full), bytes: fs.lstatSync(full).size, link: false });
      if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; break; }
    }
    if (truncated) break;
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, truncated };
}

/** An existing regular file inside the workspace (no link on the way), or null. */
export function existingFile(root: string, name: string): string | null {
  try {
    const full = resolveInside(root, name);
    return fs.lstatSync(full).isFile() ? full : null;
  } catch { return null; }
}
