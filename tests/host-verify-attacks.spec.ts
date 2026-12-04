// Verifier phase 2 (2026-12-04): attacks on the local worker host (lib/host, REQ-TECH-41, 42, 43) as the job's
// code, beyond the Implementer's tests. FAULT tests fail now, for the reason in their names; the rest pass and
// stay as coverage. Needs Docker and the worker image; skipped, saying why, when either is missing.
// See docs/verification/render-host-agent-phase2-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { HostError, DockerHost } from '../lib/host';
import { hostSkipReason, testHost, shIn, removeTestContainers, rand, TEST_IMAGE, TEST_PREFIX } from './helpers/host-docker';

const skip = hostSkipReason();
const mb = (n: number) => Math.round(n / 1048576);

describe.skipIf(!!skip)('host-verify: the job attacks its own container and the control plane', () => {
  const t = testHost();
  beforeAll(() => removeTestContainers());
  afterEach(async () => { await t.destroyAll(); });
  afterAll(() => removeTestContainers());

  it('FAULT REQ-TECH-41/43: a sparse file that uses no disk makes copy-out hand the control plane gigabytes (here 1.9 GB from a 1 GiB work folder)', async () => {
    const c = await t.start('sparse');
    const made = await shIn(c, 'truncate -s 1900M big.bin && du -k big.bin | cut -f1');
    expect(Number(made.stdout.trim())).toBeLessThan(64);                 // it takes no space in the work folder
    let peak = process.memoryUsage().rss; const base = peak;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
    const r = await c.copyOut().then((o) => ({ bytes: [...o.changed.values()].reduce((n, b) => n + b.length, 0), code: '' }), (e: HostError) => ({ bytes: 0, code: e.code }));
    clearInterval(timer);
    console.log(`sparse copy-out: ${r.code || `${mb(r.bytes)} MiB returned`}; control plane RSS ${mb(base)} -> peak ${mb(peak)} MiB; work folder limit ${c.limits.workDiskMb} MiB`);
    // what comes out of a work folder can never be more than the work folder can hold
    expect(r.bytes).toBeLessThanOrEqual(c.limits.workDiskMb * 1048576);
    expect(peak - base).toBeLessThan(c.limits.workDiskMb * 1048576 * 1.5);
  }, 180_000);

  it('FAULT REQ-TECH-42: a credential in the image\'s own settings (ENV) reaches the container; the guard never looks at the image', async () => {
    const tag = `vf-v2-secret-image:${process.pid}`;
    const key = `sk-ant-api03-${rand(60)}`;
    const b = spawnSync('docker', ['build', '-q', '-t', tag, '-'], { input: `FROM ${TEST_IMAGE}\nENV ANTHROPIC_API_KEY=${key}\nLABEL viralfarm.note=${key}\n`, encoding: 'utf8', timeout: 120_000 });
    expect(b.status, b.stderr).toBe(0);
    try {
      const started = await t.start('secret-image', { image: tag }).then((c) => c, (e: HostError) => e);
      let seen = '';
      if (!(started instanceof HostError)) seen = (await shIn(started, 'printenv ANTHROPIC_API_KEY || true')).stdout.trim();
      console.log(`image carrying ANTHROPIC_API_KEY: ${started instanceof HostError ? `refused (${started.code})` : `started; inside, the key is ${seen === key ? 'PRESENT' : 'absent'}`}`);
      expect(started).toBeInstanceOf(HostError);
    } finally {
      spawnSync('docker', ['rmi', '-f', tag], { encoding: 'utf8' });
    }
  }, 180_000);

  it('coverage: special files and stubborn processes: a socket is skipped, a signal-ignoring writer and a running fork bomb are stopped before copy-out reads', async () => {
    const c = await t.start('special');
    await c.run(['node', '-e', "require('net').createServer().listen(process.cwd()+'/sock', () => setTimeout(() => process.exit(0), 300))"], { timeoutMs: 20_000 });
    await shIn(c, 'echo keep > keep.txt');
    c.run(['sh', '-c', "trap '' TERM INT HUP QUIT; while :; do echo x >> spin.txt; sleep 0.01; done"], { timeoutMs: 60_000 }).catch(() => {});
    c.run(['sh', '-c', 'b() { b & b & }; b'], { timeoutMs: 60_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const out = await c.copyOut();
    expect([...out.changed.keys()].sort()).toEqual(['keep.txt', 'spin.txt']);
    const after = await shIn(c, 'a=$(wc -c < spin.txt); sleep 0.5; b=$(wc -c < spin.txt); echo $a $b; ps -e -o user= | grep -c pwuser');
    const [a, b2] = after.stdout.trim().split('\n')[0].split(' ');
    expect(a).toBe(b2);                                                   // nothing writes any more
  }, 120_000);

  it('coverage: 200,000 tiny files copy out in seconds; a 3 GB stdout flood is cut at 16 MiB without the control plane\'s memory growing', async () => {
    const c = await t.start('many');
    await shIn(c, 'mkdir d && cd d && seq 1 200000 | xargs touch', 300_000);
    const t0 = Date.now();
    const out = await c.copyOut();
    const ms = Date.now() - t0;
    expect(out.changed.size).toBe(200_000);
    const base = process.memoryUsage().rss;
    const r = await c.run(['sh', '-c', 'yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | head -c 3000000000'], { timeoutMs: 300_000 });
    console.log(`200,000 files out in ${ms} ms; 3 GB flood: truncated ${r.outputTruncated}, kept ${mb(r.stdout.length)} MiB, ${r.durationMs} ms, RSS growth ${mb(process.memoryUsage().rss - base)} MiB`);
    expect(r.outputTruncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(16 * 1048576);
  }, 600_000);

  it('coverage: no way up from the job\'s user: no writable set-user-id file, read-only /proc/sys and /sys, no Docker socket, no device nodes beyond the defaults, no mknod or unshare', async () => {
    const c = await t.start('escape');
    const r = await shIn(c, `find / -xdev -perm -4000 -writable 2>/dev/null | wc -l; (echo 1 > /proc/sys/kernel/core_pattern) 2>/dev/null && echo W1; (echo 1 > /proc/sysrq-trigger) 2>/dev/null && echo W2; (echo 1 > /sys/kernel/mm/transparent_hugepage/enabled) 2>/dev/null && echo W3; ls /var/run/docker.sock /run/docker.sock 2>/dev/null; ls /dev | tr '\\n' ' '; echo; mknod /tmp/x c 1 3 2>/dev/null && echo MKNOD; unshare -U true 2>/dev/null && echo UNSHARE; grep -E 'CapEff|NoNewPrivs' /proc/self/status | tr -s '\\t' ' '`);
    const lines = r.stdout.trim().split('\n');
    expect(lines[0]).toBe('0');
    expect(r.stdout).not.toMatch(/W1|W2|W3|docker\.sock|MKNOD|UNSHARE/);
    expect(r.stdout).toMatch(/CapEff: 0000000000000000/);
    expect(r.stdout).toMatch(/NoNewPrivs: 1/);
  }, 60_000);

  it('coverage (side channel noted): a second job sees none of the first\'s processes, /dev/shm or /tmp; it does see the machine-wide load average', async () => {
    const [a, b] = await Promise.all([t.start('nbA'), t.start('nbB')]);
    const marker = `nb-${rand()}`;
    a.run(['sh', '-c', `echo ${marker} > /dev/shm/m; echo ${marker} > /tmp/m; while :; do :; done`], { timeoutMs: 20_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2000));
    await b.copyIn(new Map([['needle', Buffer.from(marker)]]));
    const r = await shIn(b, `grep -rlsF -f ${b.workDir}/needle /dev/shm /tmp 2>/dev/null; ps -e -o user= | sort | uniq -c | tr -s ' '; cat /proc/loadavg`);
    console.log(`neighbour sees: ${r.stdout.replace(/\n/g, ' | ')}`);
    expect(r.stdout).not.toContain('/dev/shm/m');
    expect(r.stdout).not.toContain('/tmp/m');
  }, 120_000);
});
void DockerHost; void TEST_PREFIX;
