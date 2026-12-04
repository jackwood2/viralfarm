// REQ-TECH-41: a job's container starts from the worker image with an empty work folder; the job's saved
// files are copied in at the start and the changed files copied out at the end of each stage, by the control
// plane. Nothing else a job wrote survives the container.
// RTM: a file written outside the work folder during a stage is absent from the next container; the stage's
// changed files are present.
// Also here: the real work (a render of the sample film) runs in the hardened container and its segment
// comes out through copy-out; copy-out cannot be used to read or overwrite a file on the control plane's
// side (links, `..`, special files), checked against the real container and against crafted archives.
// Needs Docker and the worker image; skipped, saying why, when either is missing.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HostError, packTar, unpackTarStrict, saveFiles, readFolder, type FileSet } from '../lib/host';
import { hostSkipReason, testHost, shIn, inspect, removeTestContainers, rand } from './helpers/host-docker';
import { repoRoot } from './helpers/worker-media';

const skip = hostSkipReason();
if (skip) console.warn(`REQ-TECH-41: ${skip}`);

const files = (o: Record<string, string | Buffer>): FileSet => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]));
const expectHostError = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (err) => err);
  expect(e, `expected a HostError ${code}`).toBeInstanceOf(HostError);
  expect((e as HostError).code).toBe(code);
  return e as HostError;
};

describe.skipIf(!!skip)('REQ-TECH-41 a job container starts empty; files move only through the control plane', () => {
  const t = testHost();
  beforeAll(() => removeTestContainers());
  afterEach(async () => { await t.destroyAll(); });
  afterAll(() => removeTestContainers());

  it('starts from the worker image with an empty, size-limited work folder and no folder shared with the machine', async () => {
    const c = await t.start('empty');
    const ls = await shIn(c, `ls -A ${c.workDir} | wc -l; stat -c '%U %a' ${c.workDir}; grep " ${c.workDir} " /proc/mounts`);
    const [count, owner, mount] = ls.stdout.trim().split('\n');
    expect(count.trim()).toBe('0');
    expect(owner).toBe('pwuser 700');
    expect(mount).toMatch(/^tmpfs \S+ tmpfs rw,nosuid,nodev,noexec/);
    const info = inspect(c.name);
    expect(info.Config.Image).toBe('viralfarm-worker:test');
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(info.Mounts).toEqual([]);                                     // no volume, no bind mount
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.HostConfig.AutoRemove).toBe(true);
  });

  it('a stage: files copied in, the stage changes some, copy-out returns exactly the new and changed ones, and what was deleted', async () => {
    const c = await t.start('stage');
    const saved = files({ 'film.js': 'export default 1;\n', 'notes/keep.txt': 'unchanged\n', 'notes/old.txt': 'to delete\n', 'deep/a/b/c.json': '{"v":1}' });
    await c.copyIn(saved);
    const look = await shIn(c, 'cat film.js notes/keep.txt deep/a/b/c.json');
    expect(look.stdout).toBe('export default 1;\nunchanged\n{"v":1}');
    const stage = await shIn(c, 'echo "export default 2;" > film.js && rm notes/old.txt && mkdir -p parts && printf seg > parts/seg_000000.mp4 && echo done');
    expect(stage.exitCode).toBe(0);
    const out = await c.copyOut();
    expect([...out.changed.keys()].sort()).toEqual(['film.js', 'parts/seg_000000.mp4']);
    expect(out.changed.get('film.js')!.toString()).toBe('export default 2;\n');
    expect(out.deleted).toEqual(['notes/old.txt']);
  });

  it('nothing written outside the work folder survives: the next container has the saved files and nothing else', async () => {
    const marker = `m-${rand()}`;
    const a = await t.start('survive');
    await a.copyIn(files({ 'in.txt': 'from the last stage\n' }));
    const w = await shIn(a, `echo ${marker} > /tmp/stray.txt && echo ${marker} > /dev/shm/stray.txt && echo ${marker}-kept > ${a.workDir}/out.txt && mkdir -p /tmp/a/b && echo ${marker} > /tmp/a/b/c && echo ok`);
    expect(w.stdout.trim()).toBe('ok');
    // writing anywhere else is refused outright (read-only root, no write permission)
    for (const p of ['/app/stray.txt', '/app/engine/stray.js', '/home/pwuser/stray', '/etc/stray', '/var/tmp/stray', '/usr/local/bin/stray', '/root/stray']) {
      const r = await shIn(a, `echo ${marker} > ${p}`);
      expect(r.exitCode, p).not.toBe(0);
    }
    const out = await a.copyOut();
    expect([...out.changed.keys()]).toEqual(['out.txt']);
    const saved = new Map([['in.txt', Buffer.from('from the last stage\n')], ...out.changed]);
    await a.destroy();
    expect(inspect(a.name)).toBeNull();                                 // destroyed, layer and all

    const b = await t.start('survive');
    await b.copyIn(saved);
    const r = await shIn(b, `cat ${b.workDir}/out.txt; ls -A /tmp /dev/shm; grep -rlsF ${marker} /tmp /dev/shm /app /home /etc /var /run /root 2>/dev/null | grep -v '^${b.workDir}/out.txt$'; echo end`);
    const lines = r.stdout.trim().split('\n');
    expect(lines[0]).toBe(`${marker}-kept`);
    expect(r.stdout).not.toMatch(/stray\.txt|\bc\b/);
    expect(lines[lines.length - 1]).toBe('end');
    expect(lines.filter((l) => l.includes(marker) && l !== `${marker}-kept`)).toEqual([]);
  });

  it('two jobs at once cannot see each other\'s files or processes', async () => {
    const secret = `jobA-${rand()}`;
    const [a, b] = await Promise.all([t.start('isoA'), t.start('isoB')]);
    await a.copyIn(files({ 'private.txt': secret }));
    const hold = shIn(a, `sleep 27; echo ${secret} > /dev/null`, 40_000).catch(() => null);   // A's shell, the marker on its command line
    await new Promise((r) => setTimeout(r, 1000));
    // B's own script must not name the marker on its command line, so the file search reads it from a file
    // copied in, and the process list is brought out and searched here
    await b.copyIn(files({ 'needle': secret }));
    const r = await shIn(b, `grep -rlsF -f ${b.workDir}/needle / --exclude-dir=proc --exclude-dir=sys --exclude-dir=ms-playwright --exclude-dir=usr 2>/dev/null | grep -v '^${b.workDir}/needle$'; echo end`, 120_000);
    expect(r.stdout.trim()).toBe('end');                                 // no file in B holds A's marker
    const ps = await shIn(b, `for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done`);
    expect(ps.stdout).not.toContain(secret);                             // no process of A's is visible in B
    expect(ps.stdout).not.toMatch(/sleep 27/);
    expect(ps.stdout.trim().split('\n').length).toBeLessThan(8);         // B sees only its own few processes
    const seen = await shIn(a, `for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done`);
    expect(seen.stdout).toContain(secret);                               // the check can see a process: it is there, in A
    await a.run(['sh', '-c', 'kill -9 -1; exit 0'], { timeoutMs: 10_000 });
    await hold;
  }, 180_000);

  it('the real work runs in the hardened container: the sample film, copied in as the job\'s own film, renders, and the segment comes out through copy-out', async () => {
    const c = await t.start('render');
    const film = readFolder(path.join(repoRoot, 'engine/films/sample'));
    expect([...film.keys()].sort()).toEqual(['film.js', 'words.json']);
    await c.copyIn(film);
    const t0 = Date.now();
    const r = await c.run(['node', '/app/worker/render.mjs', '--film', '/job/film.js', '--first', '99', '--count', '2', '--time-check-frames', '1', '--out', `${c.workDir}/seg_000099.mp4`], { timeoutMs: 600_000, cwd: '/app' });
    const ms = Date.now() - t0;
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    const record = JSON.parse(r.stdout.trim().split('\n').pop()!);
    expect(record.count).toBe(2);
    expect(record.renderer).toMatch(/SwiftShader/);
    expect(record.loaded).toContain('/job/film.js');                    // the film came from the work folder
    expect(record.blocked).toEqual([]);
    const out = await c.copyOut();
    expect([...out.changed.keys()].sort()).toEqual(['seg_000099.mp4', 'seg_000099.mp4.json']);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-render-'));
    try {
      saveFiles(dir, out.changed);
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_read_frames,codec_name', '-of', 'json', path.join(dir, 'seg_000099.mp4')]).toString()).streams[0];
      expect(probe).toMatchObject({ codec_name: 'h264', width: 1080, height: 1920, nb_read_frames: '2' });
      console.log(`REQ-TECH-41 render in the hardened container: 2 frames + 1 time-check frame in ${ms} ms (draw ${record.drawMsPerFrame} ms/frame), segment ${out.changed.get('seg_000099.mp4')!.length} bytes`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 660_000);

  describe('copy-out cannot reach the control plane\'s files', () => {
    it('a symbolic link in the work folder (to a file, to /, to the machine\'s paths) fails the copy-out and nothing comes back', async () => {
      const c = await t.start('links');
      for (const [label, make] of [
        ['to /etc/passwd', 'ln -s /etc/passwd leak'],
        ['to the root folder', 'ln -s / rootdir'],
        ['to a control-plane path', `ln -s ${os.homedir()}/.ssh/id_rsa key`],
        ['relative, upwards', 'mkdir -p d && ln -s ../../../etc/shadow d/up'],
        ['dangling', 'ln -s /nonexistent dangling'],
      ] as const) {
        const r = await shIn(c, `cd ${c.workDir} && rm -rf ./* && echo fine > ok.txt && ${make} && echo made`);
        expect(r.stdout.trim(), label).toBe('made');
        const e = await expectHostError(c.copyOut(), 'copy-out-refused');
        expect(e.message, label).toMatch(/symbolic link/);
      }
    });

    it('a hard link or a pipe (FIFO) in the work folder fails the copy-out; copy-in refuses names outside the work folder', async () => {
      const c = await t.start('special');
      const hl = await shIn(c, `cd ${c.workDir} && echo x > a && ln a b && echo made`);
      expect(hl.stdout.trim()).toBe('made');
      expect((await expectHostError(c.copyOut(), 'copy-out-refused')).message).toMatch(/hard link/);
      // a hard link to a file outside the work folder is impossible: a different file system
      const cross = await shIn(c, `ln /etc/passwd ${c.workDir}/pw 2>&1; echo $?`);
      expect(cross.stdout.trim().split('\n').pop()).not.toBe('0');
      await shIn(c, `rm -f ${c.workDir}/* && mkfifo ${c.workDir}/pipe`);
      expect((await expectHostError(c.copyOut(), 'copy-out-refused')).message).toMatch(/pipe/);
      for (const bad of ['../x', '/etc/x', 'a/../../x']) await expectHostError(c.copyIn(files({ [bad]: 'x' })), 'bad-input');
    });

    it('a link swapped in and out while copy-out reads (processes left running) is never read through', async () => {
      const c = await t.start('swap');
      expect((await shIn(c, 'head -1 /etc/passwd')).stdout).toMatch(/^root:x:0:0/);
      // one loop swaps a file between a regular file and a link to /etc/passwd; another swaps a folder between
      // a real folder and a link to /etc (whose "hostname" a read through the link would return)
      c.run(['sh', '-c', 'while :; do ln -sf /etc/passwd sw; echo real > sw.tmp; mv -f sw.tmp sw; done'], { timeoutMs: 60_000 }).catch(() => {});
      c.run(['sh', '-c', 'while :; do rm -rf dd; ln -sfn /etc dd; rm -f dd; mkdir dd; echo inner > dd/hostname; done'], { timeoutMs: 60_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      const tally = { ok: 0, refused: 0, failed: 0 };
      for (let i = 0; i < 25; i++) {
        const out = await c.copyOut({ stopProcesses: false }).then((o) => o, (e: HostError) => e);
        if (out instanceof HostError) { tally[out.code === 'copy-out-refused' ? 'refused' : 'failed']++; expect(['copy-out-refused', 'copy-out-failed']).toContain(out.code); continue; }
        tally.ok++;
        const sw = out.changed.get('sw'), host = out.changed.get('dd/hostname');
        if (sw) expect(sw.toString()).toBe('real\n');
        if (host) expect(host.toString()).toBe('inner\n');
        for (const b of out.changed.values()) expect(b.toString()).not.toMatch(/root:x:0:0/);   // /etc/passwd's first line
      }
      console.log(`REQ-TECH-41 link swap race, 25 copy-outs with the job still running: ${JSON.stringify(tally)}; none read through a link`);
    }, 120_000);

    it('a socket is left out on purpose and named; copyOutTo writes changed files as they stream and leaves nothing behind when it refuses', async () => {
      const c = await t.start('sock');
      await c.copyIn(files({ 'same.txt': 'unchanged' }));
      await c.run(['node', '-e', "require('net').createServer().listen(process.cwd()+'/sock', () => process.exit(0))"], { timeoutMs: 20_000 });
      await shIn(c, 'echo new > new.txt && mkdir -p d/e && printf deep > d/e/f.txt && test -S sock && echo ok');
      const out = await c.copyOut();
      expect([...out.changed.keys()].sort()).toEqual(['d/e/f.txt', 'new.txt']);
      expect(out.skipped).toEqual(['sock']);
      const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-to-'));
      try {
        const to = await c.copyOutTo(dest);
        expect([...to.changed.keys()].sort()).toEqual(['d/e/f.txt', 'new.txt']);
        expect(to.skipped).toEqual(['sock']);
        expect(fs.readFileSync(path.join(dest, 'd/e/f.txt'), 'utf8')).toBe('deep');
        expect(to.changed.get('new.txt')).toMatchObject({ path: path.join(path.resolve(dest), 'new.txt'), size: 4 });
        expect(fs.existsSync(path.join(dest, 'same.txt'))).toBe(false);    // unchanged: not left behind
        fs.rmSync(path.join(dest, 'd'), { recursive: true }); fs.rmSync(path.join(dest, 'new.txt'));
        await shIn(c, 'head -c 100000 /dev/zero > zz_big.bin && ln -s /etc/passwd zz_link');
        await expectHostError(c.copyOutTo(dest), 'copy-out-refused');
        expect(fs.readdirSync(dest)).toEqual([]);                          // what it wrote before the refusal is gone
      } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    });

    it('odd but legal names come out unchanged; names that only look like ".." are not treated as ".."', async () => {
      const c = await t.start('names');
      const r = await shIn(c, `cd ${c.workDir} && printf 1 > '..evil' && printf 2 > 'a..b' && mkdir '...' && printf 3 > '.../x' && printf 4 > 'sp ace' && printf 5 > "$(printf 'new\\nline')" && echo made`);
      expect(r.stdout.trim()).toBe('made');
      const out = await c.copyOut();
      expect([...out.changed.keys()].sort()).toEqual(['...' + '/x', '..evil', 'a..b', 'new\nline', 'sp ace'].sort());
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-names-'));
      try {
        saveFiles(dir, out.changed);
        expect(fs.readFileSync(path.join(dir, '..evil'), 'utf8')).toBe('1');
        expect(fs.readdirSync(path.dirname(dir)).includes('evil')).toBe(false);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('a crafted archive (as a hosted service could hand back) with "..", an absolute name, a link or a long name hiding ".." is refused', () => {
      const ok = packTar(files({ 'a.txt': 'a' }));
      expect([...unpackTarStrict(ok).keys()]).toEqual(['a.txt']);
      // one raw tar entry: a 512-byte ustar header and its body, padded
      const entry = (name: string, type: string, body: string | Buffer = '', linkname = '') => {
        const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
        const h = Buffer.alloc(512);
        h.write(name, 0, 100); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
        h.write(data.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136);
        h.write(type, 156, 1); h.write(linkname, 157, 100); h.write('ustar\0', 257); h.write('00', 263);
        h.fill(' ', 148, 156); let s = 0; for (const b of h) s += b;
        h.write(s.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
        return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
      };
      const end = Buffer.alloc(1024);
      const pax = (rec: string) => { const body = ` ${rec}\n`; let n = body.length + 2; while (String(n).length + body.length !== n) n++; return `${n}${body}`; };
      for (const [label, archive, why] of [
        ['"../escape.txt"', [entry('../escape.txt', '0', 'x')], /\.\." part/],
        ['"a/../../escape.txt"', [entry('a/../../escape.txt', '0', 'x')], /\.\." part/],
        ['an absolute name', [entry('/etc/cron.d/x', '0', 'x')], /absolute/],
        ['a symbolic link', [entry('link', '2', '', '/etc/passwd')], /symbolic link/],
        ['a hard link', [entry('a.txt', '0', 'a'), entry('hl', '1', '', 'a.txt')], /hard link/],
        ['a device', [entry('dev', '3')], /character device/],
        ['a backslash name', [entry('win\\..\\x', '0', 'x')], /backslash/],
        ['a pax path of "../x"', [entry('PaxHeader', 'x', pax('path=../x')), entry('innocent', '0', 'x')], /\.\." part/],
        ['a pax link target', [entry('PaxHeader', 'x', pax('linkpath=/etc/passwd')), entry('innocent', '0', 'x')], /link/],
        ['a GNU long name of "../../x"', [entry('././@LongLink', 'L', '../../x\0'), entry('innocent', '0', 'x')], /\.\." part/],
        ['the same name twice', [entry('a', '0', '1'), entry('a', '0', '2')], /twice/],
        ['a file used as a folder', [entry('a', '0', '1'), entry('a/b', '0', '2')], /both a file and a folder/],
      ] as const) {
        expect(() => unpackTarStrict(Buffer.concat([...archive, end])), label).toThrow(why);
      }
      expect(() => unpackTarStrict(Buffer.concat([entry('big', '0', Buffer.alloc(2048)), end]), 1024)).toThrow(/more than 1024 bytes/);
      const bad = Buffer.from(ok); bad[0] ^= 1;
      expect(() => unpackTarStrict(bad)).toThrow(/checksum/);
    });

    it('saving on the control plane\'s side never follows a link already in the destination, and never writes outside it', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-save-'));
      try {
        const dest = path.join(base, 'dest'), outside = path.join(base, 'outside');
        fs.mkdirSync(dest); fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'victim.txt'), 'original');
        fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(dest, 'victim.txt'));
        fs.symlinkSync(outside, path.join(dest, 'sub'));
        expect(() => saveFiles(dest, files({ 'victim.txt': 'overwritten' }))).toThrow(HostError);
        expect(() => saveFiles(dest, files({ 'sub/new.txt': 'planted' }))).toThrow(/not a real folder/);
        expect(() => saveFiles(dest, files({ '../outside/victim.txt': 'overwritten' }))).toThrow(/\.\." part/);
        expect(() => saveFiles(dest, files({ '/tmp/x': 'abs' }))).toThrow(/absolute/);
        expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('original');
        expect(fs.readdirSync(outside)).toEqual(['victim.txt']);
        // a destination that is itself a link is refused
        fs.symlinkSync(outside, path.join(base, 'linkdest'));
        expect(() => saveFiles(path.join(base, 'linkdest'), files({ 'y.txt': 'y' }))).toThrow(/not a real folder/);
        expect(fs.readdirSync(outside)).toEqual(['victim.txt']);
        // the ordinary case works
        expect(saveFiles(dest, files({ 'a/b/c.txt': 'c' }))).toEqual(['a/b/c.txt']);
        expect(fs.readFileSync(path.join(dest, 'a/b/c.txt'), 'utf8')).toBe('c');
        // reading a folder to copy in refuses a link inside it too
        expect(() => readFolder(dest)).toThrow(/not a regular file or folder/);
      } finally { fs.rmSync(base, { recursive: true, force: true }); }
    });
  });

  it('destroy is idempotent and leaves no container behind', async () => {
    const c = await t.start('destroy');
    await c.destroy();
    await c.destroy();
    expect(inspect(c.name)).toBeNull();
    await expectHostError(c.run(['true'], { timeoutMs: 5000 }), 'gone');
  });

  // Found 2026-12-04 on an x86 Linux machine (tests/pipeline-verify2-resume.spec.ts, "agent fix"): the check stage
  // destroys the agent's container on abort and again in its own clean-up, at once. Docker answers the second
  // `rm -f` at once ("removal ... already in progress"), so that call returned while the container still existed.
  it('destroy called twice at once (an abort and a clean-up): whichever returns first, the container is gone', async () => {
    for (let i = 0; i < 3; i++) {
      const c = await t.start(`destroy2-${i}`);
      await shIn(c, 'echo x > f');
      const seen: (string | null)[] = [];
      const one = () => c.destroy().then(() => { seen.push(inspect(c.name) ? 'still there' : null); });
      await Promise.all([one(), one()]);
      expect(seen).toEqual([null, null]);
    }
  });
});
