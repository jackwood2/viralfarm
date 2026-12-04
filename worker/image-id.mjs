// Prints the worker image's identity, run once while the image is built (worker/Dockerfile):
// "viralfarm-worker <arch> <hash>", the hash over what decides a segment's pixels and encoding: the base
// image's digest, the ffmpeg build, the installed package versions, the lock file, the engine and the worker.
// Two builds from the same inputs get the same identity; any change to them gives a new one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const h = crypto.createHash('sha256');
const add = (label, data) => { h.update(label + '\0'); h.update(data); h.update('\0'); };

add('base', process.env.WORKER_BASE_IMAGE || 'unknown');
add('arch', os.arch());
add('ffmpeg', execFileSync('ffmpeg', ['-version']).toString().split('\n')[0]);
add('packages', execFileSync('dpkg-query', ['-W', '-f', '${Package} ${Version}\n']).toString());
add('lock', fs.readFileSync(path.join(root, 'package-lock.json')));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
for (const d of ['engine', 'worker']) for (const f of walk(path.join(root, d))) add(path.relative(root, f), fs.readFileSync(f));

process.stdout.write(`viralfarm-worker ${os.arch()} ${h.digest('hex').slice(0, 16)}\n`);
