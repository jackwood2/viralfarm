// The control plane's side of a turn's workspace (REQ-TECH-74): what is copied out of it, within limits,
// and what is put back into it before a turn. The agent has no access to storage; it only leaves files in
// its workspace, and this code decides what of them is kept:
//   - the video's code: text files of the allowed kinds under `film/`, each within CODE_MAX_FILE_BYTES; a
//     version within CODE_MAX_FILES and CODE_MAX_TOTAL_BYTES, or none at all;
//   - the voice: audio files and their word timings (`<name>.words.json`) under `voice/`, within VOICE_MAX_FILES
//     and VOICE_MAX_FILE_BYTES, and only those whose bytes the voice tool reported (or that were restored from
//     the last version): the agent cannot slip a file in among them;
//   - a video: only the file the turn's outcome names, checked to be an mp4 inside the workspace, within
//     VIDEO_MAX_BYTES, and hashing to a video the render tool reported in this turn.
// Everything else (a video left among the code, a stray file anywhere else, a link) is not kept, and is
// discarded with the workspace when the turn ends.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { CopyOutLimits } from './config';
import { ProjectsError } from './errors';
import { CODE_EXTENSIONS, filmFileRefusal, MAX_FOLDER_DEPTH, PLAIN_NAME } from './film-rules';
import { looksLikeMp4 } from './media';
import type { ProjectStore } from './store';
import { keys } from './store';
import { WORKSPACE } from './types';

/** File kinds kept as the video's code (./film-rules.ts: the one rule write_file also applies). */
export { CODE_EXTENSIONS };
/** File kinds kept as voice audio. */
export const VOICE_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac'];
/** The voice tool's word timings, kept beside the audio. */
export const VOICE_WORDS_SUFFIX = '.words.json';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NAME = PLAIN_NAME;

export interface ManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
  role: 'code' | 'voice';
}

export interface CopiedFile extends ManifestEntry {
  data: Buffer;
}

export interface CopyOut {
  /** The files to keep, code then voice, each sorted by path. Empty when `refused` is set. */
  files: CopiedFile[];
  /** Files under film/ or voice/ that were not kept, and why. */
  skipped: { path: string; why: string }[];
  /** Set when the version as a whole is over a limit: nothing is kept from this save. */
  refused: string | null;
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Reads what is to be kept from the workspace. Never follows a link; never reads a file over its limit. A file under
 * voice/ is kept only if `voiceMadeByTool` says its hash is one the voice tool made (default: none is).
 */
export function copyOut(workspaceDir: string, limits: CopyOutLimits, voiceMadeByTool: (sha256: string) => boolean = () => false): CopyOut {
  const skipped: { path: string; why: string }[] = [];
  const code = collect(workspaceDir, WORKSPACE.code, CODE_EXTENSIONS, limits.codeMaxFileBytes, 'code', skipped);
  const voice = collect(workspaceDir, WORKSPACE.voice, [...VOICE_EXTENSIONS, VOICE_WORDS_SUFFIX], limits.voiceMaxFileBytes, 'voice', skipped).filter((f) => {
    if (voiceMadeByTool(f.sha256)) return true;
    skipped.push({ path: `${WORKSPACE.voice}/${f.path}`, why: 'not made by the voice tool' });
    return false;
  });
  const codeBytes = code.reduce((s, f) => s + f.bytes, 0);
  let refused: string | null = null;
  if (code.length > limits.codeMaxFiles) refused = `the code has ${code.length} files, more than CODE_MAX_FILES (${limits.codeMaxFiles})`;
  else if (codeBytes > limits.codeMaxTotalBytes) refused = `the code has ${codeBytes} bytes, more than CODE_MAX_TOTAL_BYTES (${limits.codeMaxTotalBytes})`;
  else if (voice.length > limits.voiceMaxFiles) refused = `there are ${voice.length} voice files, more than VOICE_MAX_FILES (${limits.voiceMaxFiles})`;
  return refused ? { files: [], skipped, refused } : { files: [...code, ...voice], skipped, refused: null };
}

function collect(
  workspaceDir: string,
  sub: string,
  extensions: string[],
  maxFileBytes: number,
  role: 'code' | 'voice',
  skipped: { path: string; why: string }[],
): CopiedFile[] {
  const root = path.join(path.resolve(workspaceDir), sub);
  const st = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!st) return [];
  if (!st.isDirectory() || st.isSymbolicLink()) {
    skipped.push({ path: sub, why: 'not a real folder' });
    return [];
  }
  const out: CopiedFile[] = [];
  const walk = (rel: string, depth: number) => {
    for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      const shown = `${sub}/${name}`;
      if (!NAME.test(ent.name)) { skipped.push({ path: shown, why: 'a name that is not plain' }); continue; }
      const s = fs.lstatSync(path.join(root, name));
      if (s.isSymbolicLink()) { skipped.push({ path: shown, why: 'a link' }); continue; }
      if (s.isDirectory()) {
        if (depth >= MAX_FOLDER_DEPTH) skipped.push({ path: shown, why: 'folders nested too deep' });
        else walk(name, depth + 1);
        continue;
      }
      if (!s.isFile()) { skipped.push({ path: shown, why: 'not a regular file' }); continue; }
      if (role === 'code') {
        const why = filmFileRefusal(name, s.size, { codeMaxFileBytes: maxFileBytes });
        if (why) { skipped.push({ path: shown, why }); continue; }
      }
      const lower = ent.name.toLowerCase();
      if (!extensions.some((x) => (x.startsWith('.') && x.split('.').length > 2 ? lower.endsWith(x) : path.extname(lower) === x))) { skipped.push({ path: shown, why: `not a ${role} file` }); continue; }
      if (s.size > maxFileBytes) { skipped.push({ path: shown, why: `${s.size} bytes, over the limit of ${maxFileBytes}` }); continue; }
      const data = readNoFollow(path.join(root, name), maxFileBytes);
      if (data === null) { skipped.push({ path: shown, why: `over the limit of ${maxFileBytes} bytes, or changed while read` }); continue; }
      if (role === 'code' && !isUtf8(data)) { skipped.push({ path: shown, why: 'not text' }); continue; }
      out.push({ path: name, sha256: sha256(data), bytes: data.length, role, data });
    }
  };
  walk('', 0);
  return out;
}

/**
 * The film's files now (count and bytes), the file at `exclude` (relative to film/) left out: what write_file's check
 * adds a new file to. Links and files the rule would not keep are not counted (they are not kept either).
 */
export function filmFilesNow(workspaceDir: string, exclude: string): { files: number; totalBytes: number } {
  const root = path.join(path.resolve(workspaceDir), WORKSPACE.code);
  let files = 0;
  let totalBytes = 0;
  const walk = (rel: string, depth: number) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { if (depth < MAX_FOLDER_DEPTH) walk(name, depth + 1); continue; }
      if (!ent.isFile() || name === exclude) continue;
      const size = fs.lstatSync(path.join(root, name)).size;
      if (filmFileRefusal(name, size) === null) { files += 1; totalBytes += size; }
    }
  };
  walk('', 0);
  return { files, totalBytes };
}

/** Reads at most max bytes through a descriptor opened without following a link; null if the file is longer. */
function readNoFollow(file: string, max: number): Buffer | null {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r === 0) break;
      n += r;
      if (n > max) return null;
    }
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function isUtf8(b: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return !b.includes(0);
  } catch {
    return false;
  }
}

/** Puts a version's files (code and voice) into a workspace, each checked against its recorded hash. */
export async function restoreVersion(store: ProjectStore, projectId: string, manifest: ManifestEntry[], workspaceDir: string): Promise<void> {
  for (const f of manifest) {
    const key = f.role === 'code' ? keys.codeBlob(projectId, f.sha256) : keys.voiceBlob(projectId, f.sha256);
    const data = await store.get(key);
    if (sha256(data) !== f.sha256) throw new ProjectsError(`stored object ${key} does not match its recorded hash`, 'refused_file');
    const parts = f.path.split('/');
    if (parts.some((p) => !NAME.test(p))) throw new ProjectsError(`a manifest path is not plain: ${f.path}`, 'invalid');
    const dest = path.join(workspaceDir, f.role === 'code' ? WORKSPACE.code : WORKSPACE.voice, ...parts);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
}

/**
 * Takes the video the outcome names out of the workspace into a private copy, checked: inside the workspace
 * (after resolving links), a regular file, an mp4, within VIDEO_MAX_BYTES. The copy, not the workspace file,
 * is what is stored, so the agent cannot change it between the check and the storing.
 */
export function takeVideo(workspaceDir: string, mp4Path: string, maxBytes: number, scratchDir: string): { file: string; bytes: number; sha256: string } {
  if (typeof mp4Path !== 'string' || !mp4Path) throw new ProjectsError('the outcome names no video file', 'refused_file');
  const ws = fs.realpathSync(workspaceDir);
  const asked = path.resolve(ws, mp4Path);
  const st = fs.lstatSync(asked, { throwIfNoEntry: false });
  if (!st) throw new ProjectsError('the video file the outcome names does not exist', 'refused_file');
  if (st.isSymbolicLink() || !st.isFile()) throw new ProjectsError('the video the outcome names is not a regular file', 'refused_file');
  const real = fs.realpathSync(asked);
  if (real !== asked || !real.startsWith(ws + path.sep)) throw new ProjectsError('the video the outcome names is outside the workspace', 'refused_file');
  const top = path.relative(ws, real).split(path.sep)[0];
  if (top === WORKSPACE.code || top === WORKSPACE.voice) {
    // a video among the code or the voice is not a render tool's output
    throw new ProjectsError('the video the outcome names sits among the code or the voice files', 'refused_file');
  }
  if (st.size > maxBytes) throw new ProjectsError(`the video has ${st.size} bytes, more than VIDEO_MAX_BYTES (${maxBytes})`, 'limit');
  fs.mkdirSync(scratchDir, { recursive: true });
  const copy = path.join(scratchDir, `video-${randomUUID()}.mp4`);
  const fd = fs.openSync(real, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    if (!looksLikeMp4(fd)) throw new ProjectsError('the video the outcome names is not an mp4', 'refused_file');
    const out = fs.openSync(copy, 'wx', 0o600);
    const hash = createHash('sha256');
    let total = 0;
    try {
      const buf = Buffer.alloc(1 << 20);
      for (;;) {
        const r = fs.readSync(fd, buf, 0, buf.length, total);
        if (r === 0) break;
        total += r;
        if (total > maxBytes) throw new ProjectsError(`the video grew past VIDEO_MAX_BYTES (${maxBytes}) while it was copied`, 'limit');
        hash.update(buf.subarray(0, r));
        fs.writeSync(out, buf, 0, r);
      }
    } finally {
      fs.closeSync(out);
    }
    return { file: copy, bytes: total, sha256: hash.digest('hex') };
  } catch (e) {
    fs.rmSync(copy, { force: true });
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}
