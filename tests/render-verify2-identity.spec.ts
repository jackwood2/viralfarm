// Verifier phase 2 (2026-12-04): the measured image identity (REQ-TECH-36, 44). Needs Docker and the worker image
// (tests/helpers/host-docker.ts); skipped, saying why, when either is missing. The FAULT test fails now.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { hostSkipReason, TEST_IMAGE } from './helpers/host-docker';

const skip = hostSkipReason();
const inImage = (name: string, script: string, user = '1001:1001') => spawnSync('docker', ['run', '--rm', '-i', '--name', `vf-v2-${name}-${process.pid}`, ...(user === '1001:1001' ? ['--read-only'] : []), '--tmpfs', '/tmp:size=512m',
  '--shm-size=1g', '--user', user, '-e', 'HOME=/tmp', '--network', 'none', '--entrypoint', 'sh', TEST_IMAGE, '-s'], { input: script, encoding: 'utf8', timeout: 300_000 });
const ID = `node -e "import('/app/worker/identity.mjs').then((m) => console.log(m.imageIdentity()))"`;

describe.skipIf(!!skip)('render-verify2: the image identity', () => {
  it('coverage: the same in two containers; changes when an engine file changes (even a README, which decides no pixel)', () => {
    const a = inImage('id-a', ID).stdout.trim(), b = inImage('id-b', ID).stdout.trim();
    const c = inImage('id-c', `echo x >> /app/engine/README.md && ${ID}`, '0:0').stdout.trim();  // root, writable root file system: only to change the image's file
    console.log(`identity: ${a} | again ${b} | README changed ${c}`);
    expect(a).toMatch(/^viralfarm-worker /);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  }, 120_000);

  it('FAULT REQ-TECH-36/44: a fontconfig file the job writes in its home (/tmp) changes the pixels, and the recorded identity stays the same', () => {
    const r = inImage('fc', `cd /app
node worker/render.mjs --film /engine/films/sample/film.js --first 10 --count 1 --scale 0.5 --fps 30 --out /tmp/a.mp4 >/tmp/a.json || exit 1
mkdir -p /tmp/.config/fontconfig
printf '%s' '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><match target="font"><edit name="antialias" mode="assign"><bool>false</bool></edit></match></fontconfig>' > /tmp/.config/fontconfig/fonts.conf
node worker/render.mjs --film /engine/films/sample/film.js --first 10 --count 1 --scale 0.5 --fps 30 --out /tmp/b.mp4 >/tmp/b.json || exit 1
node -e "const a=require('/tmp/a.json'),b=require('/tmp/b.json');console.log(JSON.stringify({sameImage:a.image===b.image,samePixels:a.head.png===b.head.png}))"
`);
    const out = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
    console.log(`fontconfig in the job's home: ${JSON.stringify(out)} ${r.stderr.slice(-300)}`);
    expect(out.sameImage).toBe(true);
    // pixels that differ must come with a different identity
    expect(out.samePixels).toBe(true);
  }, 300_000);
});
