// Which worker image a segment was drawn in (REQ-TECH-36). Inside the image, the build writes an identity
// (a hash of the base image's digest, the pinned packages, the engine, the worker and the lock file, and
// the machine's architecture) to IMAGE_ID_FILE. Outside it, the identity says it is a local machine.
import fs from 'node:fs';
import os from 'node:os';

export const IMAGE_ID_FILE = '/etc/viralfarm-worker-image';

export function imageIdentity() {
  try {
    const id = fs.readFileSync(IMAGE_ID_FILE, 'utf8').trim();
    if (id) return id;
  } catch { /* not in the image */ }
  return `local ${os.platform()}-${os.arch()} node ${process.version}`;
}
