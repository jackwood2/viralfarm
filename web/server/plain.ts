// Which back-end messages a creator may be shown as they are (REQ-PROD-77; item 5 of docs/handover/fix-web-payments.md).
// No import: the tests load it directly.

/**
 * Whether a back-end message may be shown to a creator as it is: plain words only. Anything that could be a path, a
 * command line, a setting's name, code or a stack (a slash, a backslash, an underscore, `=`, quotes, brackets, a tool's
 * name, a line break, a file name) is not.
 */
export function plainForCreator(m: string): boolean {
  if (m.length < 3 || m.length > 240) return false;
  if (!/^[A-Za-z0-9 ,.;:'’()?!-]+$/.test(m)) return false;
  if (/\b(ffmpeg|ffprobe|tmp|stack|at [A-Za-z]+\.|node|sql|postgres|error:)\b/i.test(m)) return false;
  if (/\.(png|jpe?g|gif|webp|mp4|ts|js|mjs|json|sh)\b/i.test(m)) return false;
  if (/(^|\s)-{1,2}[a-z]/i.test(m)) return false; // a command-line option
  return true;
}

