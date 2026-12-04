// Which film files are kept (REQ-TECH-74): ONE rule, applied twice: by the agent's write_file when the file is written
// (lib/runner/tools.ts refuses it there and then, telling the agent what is allowed: P2 of
// docs/verification/projects-runner-render-2026-12-04.md) and by the copy-out at every save (./workspace.ts), so a file
// the agent was told was written is a file that is kept, and the other way round.
//
// No file system here: a path (relative to film/) and a length in, a refusal (or null) out.

/** File kinds kept as the video's code. Text only. */
export const CODE_EXTENSIONS = ['.js', '.mjs', '.json', '.glsl', '.vert', '.frag', '.css', '.html', '.md', '.txt', '.svg'];
/** One part of a kept path: ASCII letters, digits, `.`, `_`, `-`, starting with a letter or digit, at most 128. */
export const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Folders under film/ (and voice/) nested at most this deep. */
export const MAX_FOLDER_DEPTH = 8;

/** The limits the rule needs (lib/projects' settings CODE_MAX_FILE_BYTES, CODE_MAX_FILES, CODE_MAX_TOTAL_BYTES). */
export interface FilmLimits {
  codeMaxFileBytes: number;
  codeMaxFiles?: number;
  codeMaxTotalBytes?: number;
}

/** What is allowed, in words, for a refusal the agent reads. */
export function filmRulesText(l?: FilmLimits): string {
  return [
    `film files are text files named with ASCII letters, digits, ".", "_" and "-" (starting with a letter or digit), ending in ${CODE_EXTENSIONS.join(' ')}`,
    `in folders at most ${MAX_FOLDER_DEPTH} deep`,
    ...(l ? [`each at most ${l.codeMaxFileBytes} bytes`] : []),
    ...(l?.codeMaxFiles ? [`at most ${l.codeMaxFiles} files`] : []),
    ...(l?.codeMaxTotalBytes ? [`at most ${l.codeMaxTotalBytes} bytes in all`] : []),
  ].join(', ');
}

/**
 * Why a file under film/ would not be kept, or null if it would be. `rel` is the path relative to film/ ("a/b.js"), as
 * written (no "." or ".." parts, no empty parts: callers normalise first). `bytes` is its length in bytes; `others` the
 * film's other files (count and total bytes, this path excluded), when the caller knows them.
 */
export function filmFileRefusal(rel: string, bytes: number, limits?: FilmLimits, others?: { files: number; totalBytes: number }): string | null {
  const parts = rel.split('/');
  if (!rel || parts.some((p) => p === '' || p === '.' || p === '..')) return 'not a plain path';
  const bad = parts.find((p) => !PLAIN_NAME.test(p));
  if (bad !== undefined) return `"${bad}" is not a plain name (ASCII letters, digits, ".", "_", "-", starting with a letter or digit)`;
  if (parts.length - 1 > MAX_FOLDER_DEPTH) return `folders nested more than ${MAX_FOLDER_DEPTH} deep`;
  const name = parts[parts.length - 1].toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  if (!CODE_EXTENSIONS.includes(ext)) return `${ext ? `"${ext}"` : 'no extension'} is not a kind of film file kept (${CODE_EXTENSIONS.join(' ')})`;
  if (limits && bytes > limits.codeMaxFileBytes) return `${bytes} bytes, over the limit of ${limits.codeMaxFileBytes} per file`;
  if (limits && others) {
    if (limits.codeMaxFiles && others.files + 1 > limits.codeMaxFiles) return `the film would have ${others.files + 1} files, more than the ${limits.codeMaxFiles} kept`;
    if (limits.codeMaxTotalBytes && others.totalBytes + bytes > limits.codeMaxTotalBytes) return `the film would have ${others.totalBytes + bytes} bytes, more than the ${limits.codeMaxTotalBytes} kept`;
  }
  return null;
}
