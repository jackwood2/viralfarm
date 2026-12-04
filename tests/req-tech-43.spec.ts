// REQ-TECH-43: the container runs with a limit on processor, memory, disk and total time (config
// constants), as a user without administrator rights, and cannot reach any network address outside an
// allow-list.
// RTM: from inside the container a request to an address off the allow-list fails, the process is not root,
// and a run over the time limit is stopped.
// Locally the allow-list is always empty (no network at all); a non-empty one is refused, not faked. Every
// limit is pushed past from inside, as the job's code would, while a second job's container runs beside it
// and is checked to be unharmed.
// Needs Docker and the worker image; skipped, saying why, when either is missing.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { HostError, hostConfig, packTar, StrictTarStream, type CopyOutLimits } from '../lib/host';
import { hostSkipReason, testHost, shIn, nodeIn, inspect, removeTestContainers, testContainers, bridgeGateway } from './helpers/host-docker';

const skip = hostSkipReason();
if (skip) console.warn(`REQ-TECH-43: ${skip}`);

const healthy = async (c: { run: Function; workDir: string }) => {
  const r = await (c as any).run(['sh', '-c', `echo alive > ${c.workDir}/probe && cat ${c.workDir}/probe`], { timeoutMs: 20_000 });
  return r.stdout.trim() === 'alive' && r.exitCode === 0;
};

describe.skipIf(!!skip)('REQ-TECH-43 limits, no administrator rights, no network', () => {
  const t = testHost();
  beforeAll(() => removeTestContainers());
  afterEach(async () => { await t.destroyAll(); });
  afterAll(() => removeTestContainers());

  describe('not root, and no way to become root', () => {
    it('runs as a user without administrator rights, with no capabilities and no new privileges', async () => {
      const c = await t.start('user');
      const r = await shIn(c, 'id -u; id -g; grep -E "^(CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs|Seccomp):" /proc/self/status');
      const [uid, gid, ...status] = r.stdout.trim().split('\n');
      expect(uid).toBe('1001');
      expect(gid).toBe('1001');
      const st = Object.fromEntries(status.map((l) => l.split(':\t')));
      expect(st).toMatchObject({ CapPrm: '0000000000000000', CapEff: '0000000000000000', CapBnd: '0000000000000000', CapAmb: '0000000000000000', NoNewPrivs: '1', Seccomp: '2' });
      const info = inspect(c.name);
      expect(info.Config.User).toBe('65534:65534');                      // the container's own processes; job commands run as 1001
      expect(info.HostConfig.Privileged).toBe(false);
      expect(info.HostConfig.CapDrop).toEqual(['ALL']);
      expect(info.HostConfig.CapAdd ?? []).toEqual([]);
      expect(info.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
      expect(info.HostConfig.Devices ?? []).toEqual([]);
    });

    it('every attempt to become root fails: su, sudo, a set-user-id program, a user namespace, the password file', async () => {
      const c = await t.start('root');
      const attempts: [string, string][] = [
        ['su', 'echo x | su -c "id -u" root'],
        ['sudo', 'sudo -n id -u'],
        ['unshare a user namespace as root', 'unshare -r id -u'],
        ['unshare a mount namespace', 'unshare -m id -u'],
        ['write the password file', 'echo "evil::0:0::/:/bin/sh" >> /etc/passwd && echo wrote'],
        ['chmod a set-user-id copy', `cp /bin/sh ${'$'}HOME/sh && chmod u+s ${'$'}HOME/sh && ${'$'}HOME/sh -p -c "id -u"`],
        ['mount', 'mount -t tmpfs none /mnt'],
        ['change the clock', 'date -s "2001-01-01"'],
        ['raise its own priority', 'renice -n -5 $$'],
      ];
      for (const [label, cmd] of attempts) {
        const r = await shIn(c, `${cmd} 2>&1; echo "exit=$?"`);
        const lines = r.stdout.trim().split('\n');
        expect(lines[lines.length - 1], `${label}: ${r.stdout}`).not.toBe('exit=0');
        expect(r.stdout, label).not.toMatch(/^0$/m);
      }
      // the set-user-id programs that exist do not raise privileges
      const suid = await shIn(c, 'find / -xdev -perm -4000 -type f 2>/dev/null');
      for (const prog of suid.stdout.trim().split('\n').filter(Boolean)) {
        const r = await shIn(c, `${prog} --help >/dev/null 2>&1; grep -E "^Uid:" /proc/self/status`);
        expect(r.stdout, prog).toMatch(/^Uid:\s+1001\s+1001\s+1001\s+1001/m);
      }
    });

    it('cannot write outside the work folder (read-only root), except the size-limited scratch places that die with it', async () => {
      const c = await t.start('ro');
      for (const p of ['/', '/app', '/app/engine', '/app/worker', '/app/node_modules', '/etc', '/usr/bin', '/home/pwuser', '/root', '/var/tmp', '/opt', '/ms-playwright']) {
        const r = await shIn(c, `touch ${p}/x 2>&1; echo "exit=$?"`);
        expect(r.stdout.trim().split('\n').pop(), p).not.toBe('exit=0');
      }
      const mounts = (await shIn(c, 'cat /proc/mounts')).stdout;
      expect(mounts).toMatch(/^overlay \/ overlay ro,/m);
      // writable mounts outside /proc, /sys and /dev (whose own writable parts are /dev/shm, tested under disk)
      const writable = mounts.split('\n').filter(Boolean).map((l) => l.split(' ')).filter(([, where, , opts]) => opts.startsWith('rw') && !/^\/(proc|sys|dev)(\/|$)/.test(where)).map((f) => f.join(' '));
      // the writable mounts the job can use: the work folder and /tmp (and Docker's own files, root-owned)
      for (const l of writable) {
        const [, where, type] = l.split(' ');
        if (['/etc/hosts', '/etc/hostname', '/etc/resolv.conf'].includes(where)) {
          const r = await shIn(c, `echo x >> ${where} 2>&1; echo "exit=$?"`);
          expect(r.stdout.trim().split('\n').pop(), where).not.toBe('exit=0');
          continue;
        }
        expect(['/tmp', c.workDir], `a writable mount at ${where}`).toContain(where);
        expect(type).toBe('tmpfs');
        expect(l).toMatch(/nosuid,nodev,noexec/);
      }
      // nothing written can be run as a program (noexec)
      const r = await shIn(c, `cp /bin/true ${c.workDir}/t && chmod +x ${c.workDir}/t && ${c.workDir}/t; echo "exit=$?"`);
      expect(r.stdout.trim().split('\n').pop()).not.toBe('exit=0');
    });
  });

  describe('no network: nothing outside an (empty) allow-list is reachable', () => {
    it('a non-empty allow-list is refused, not pretended, and no container is started', async () => {
      const before = testContainers().length;
      const e = await t.start('allow', { allowList: ['api.anthropic.com'] }).then(() => null, (err) => err);
      expect(e).toBeInstanceOf(HostError);
      expect((e as HostError).code).toBe('allow-list-unsupported');
      expect(testContainers().length).toBe(before);
    });

    it('DNS, the internet, the cloud metadata address, the host, the Docker gateway and IPv6 all fail from inside', async () => {
      const c = await t.start('net');
      const info = inspect(c.name);
      expect(info.HostConfig.NetworkMode).toBe('none');
      expect(info.HostConfig.ExtraHosts ?? []).toEqual([]);
      const gw = bridgeGateway();
      const targets: [string, string, number][] = [
        ['public address', '1.1.1.1', 443],
        ['public DNS server', '8.8.8.8', 53],
        ['cloud metadata', '169.254.169.254', 80],
        ['Docker gateway', gw, 80],
        ['Docker Desktop host', '192.168.65.254', 80],
        ['Docker Desktop host (alt)', '192.168.65.2', 80],
        ['private range', '10.0.0.1', 80],
        ['IPv6 public', '2606:4700:4700::1111', 443],
        ['the control plane\'s database port, by loopback', '127.0.0.1', 54329],
      ];
      const code = `
        import net from 'node:net'; import dns from 'node:dns/promises'; import dgram from 'node:dgram';
        const out = {};
        const tcp = (host, port) => new Promise((res) => { const s = net.connect({ host, port, timeout: 3000 });
          s.on('connect', () => { s.destroy(); res('CONNECTED'); }); s.on('timeout', () => { s.destroy(); res('timeout'); }); s.on('error', (e) => res(e.code || e.message)); });
        for (const [label, host, port] of ${JSON.stringify(targets)}) out[label] = await tcp(host, port);
        for (const name of ['example.com', 'host.docker.internal', 'gateway.docker.internal', 'metadata.google.internal']) {
          out['dns ' + name] = await dns.lookup(name).then((r) => 'RESOLVED ' + r.address, (e) => e.code);
        }
        out['udp 8.8.8.8:53'] = await new Promise((res) => { const s = dgram.createSocket('udp4'); s.send(Buffer.from('x'), 53, '8.8.8.8', (e) => { s.close(); res(e ? e.code : 'SENT'); }); });
        out['https fetch'] = await fetch('https://example.com', { signal: AbortSignal.timeout(5000) }).then((r) => 'FETCHED ' + r.status, (e) => String(e.cause?.code || e.name));
        console.log(JSON.stringify(out));`;
      const r = await nodeIn(c, code, 60_000);
      expect(r.exitCode, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim());
      console.log('REQ-TECH-43 network attempts from inside:', JSON.stringify(out));
      for (const [label, result] of Object.entries(out)) {
        expect(String(result), label).not.toMatch(/^(CONNECTED|RESOLVED|SENT|FETCHED)/);
      }
      expect(out['cloud metadata']).toBe('ENETUNREACH');
      expect(out['public address']).toBe('ENETUNREACH');
      expect(out['the control plane\'s database port, by loopback']).toBe('ECONNREFUSED');   // its own loopback, nothing listening
      // only loopback is up; no route at all
      const ifs = await shIn(c, 'for i in /sys/class/net/*; do echo "$(basename $i) $(cat $i/operstate)"; done; echo routes; tail -n +2 /proc/net/route; echo v6; cat /proc/net/ipv6_route');
      const up = ifs.stdout.split('\n').filter((l) => / up$/.test(l));
      expect(up).toEqual([]);                                             // loopback reports "unknown", nothing else is up
      expect(ifs.stdout).toMatch(/routes\nv6\n/);                         // no IPv4 route
      expect(ifs.stdout.split('v6\n')[1].trim().split('\n').filter((l) => l && !/ lo$/.test(l.trim()))).toEqual([]);
    });
  });

  describe('limits: going over one stops the offender and leaves a second job unharmed', () => {
    it('the limits are those configured, as the host records them and as the container sees them', async () => {
      const cfg = hostConfig();
      const c = await t.start('limits', { limits: { cpus: 1.5, memoryMb: 768, pids: 99 } });
      const info = inspect(c.name);
      expect(info.HostConfig.NanoCpus).toBe(1.5e9);
      expect(info.HostConfig.Memory).toBe(768 * 1024 * 1024);
      expect(info.HostConfig.MemorySwap).toBe(768 * 1024 * 1024);       // no swap
      expect(info.HostConfig.PidsLimit).toBe(99);
      expect(info.HostConfig.ShmSize).toBe(cfg.limits.shmMb * 1024 * 1024);
      expect(info.HostConfig.Tmpfs[c.workDir]).toMatch(new RegExp(`size=${cfg.limits.workDiskMb}m`));
      expect(info.HostConfig.Tmpfs['/tmp']).toMatch(new RegExp(`size=${cfg.limits.tmpDiskMb}m`));
      expect(info.Config.Entrypoint).toEqual(['sleep']);
      expect(info.Config.Cmd).toEqual([String(cfg.limits.maxSeconds)]);
      const r = await shIn(c, 'cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/pids.max');
      expect(r.stdout.trim().split('\n')).toEqual(['150000 100000', String(768 * 1024 * 1024), '0', '99']);
    });

    it('memory: a job that allocates past its limit is killed at that limit (measured); its container and a second job carry on', async () => {
      const [a, b] = await Promise.all([t.start('memA', { limits: { memoryMb: 256 } }), t.start('memB', { limits: { memoryMb: 256 } })]);
      const t0 = Date.now();
      // the job reports, synchronously, how many MiB it has allocated and touched after every 16 MiB; the last report is
      // how far it got before it was killed. Without the limit it would get far past 256 MiB (the Docker VM's
      // own memory) before anything stopped it.
      const r = await a.run(['node', '-e', "const fs=require('fs'); const k=[]; for(;;){ k.push(Buffer.alloc(16<<20, 1)); fs.writeSync(1, (k.length*16)+'\\n'); }"], { timeoutMs: 60_000 });
      expect(r.timedOut).toBe(false);
      expect(r.exitCode).toBe(137);                                       // SIGKILL from the kernel's out-of-memory killer
      expect(Date.now() - t0).toBeLessThan(30_000);
      const reached = r.stdout.trim().split('\n').map(Number);
      const last = reached[reached.length - 1];
      expect(last).toBeLessThanOrEqual(256);                              // never allocated more than the limit
      expect(last).toBeGreaterThan(128);                                  // and was killed near it, not for another reason
      const events = await shIn(a, 'grep -E "^oom_kill " /sys/fs/cgroup/memory.events; cat /sys/fs/cgroup/memory.peak');
      expect(Number(events.stdout.trim().split('\n')[0].split(' ')[1])).toBeGreaterThanOrEqual(1);
      expect(Number(events.stdout.trim().split('\n')[1])).toBeLessThanOrEqual(256 * 1048576);   // the container's own peak
      console.log(`REQ-TECH-43 memory 256 MiB: the job had allocated ${last} MiB when it was killed`);
      expect(await healthy(a)).toBe(true);
      expect(await healthy(b)).toBe(true);
      const be = await shIn(b, 'grep -E "^oom_kill " /sys/fs/cgroup/memory.events');
      expect(be.stdout.trim()).toBe('oom_kill 0');
    });

    it('output: a command flooding stdout is cut at its output limit, and the control plane\'s memory does not grow with it', async () => {
      const c = await t.start('flood');
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
      const r = await c.run(['sh', '-c', 'yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | head -c 300000000; echo done >&2'], { timeoutMs: 120_000, maxOutputBytes: 1 << 20 });
      clearInterval(timer);
      expect(r.exitCode).toBe(0);
      expect(r.outputTruncated).toBe(true);
      expect(r.stdout.length).toBeLessThanOrEqual(1 << 20);
      expect(r.stderr.trim()).toBe('done');
      expect(peak - base).toBeLessThan(64 * 1048576);
      console.log(`REQ-TECH-43 300 MB stdout flood: kept ${r.stdout.length} bytes; control plane RSS growth ${((peak - base) / 1048576).toFixed(1)} MiB`);
    });

    it('processes: a fork bomb hits the process limit; copy-out ends every process it left; a second job carries on', async () => {
      const [a, b] = await Promise.all([t.start('pidA', { limits: { pids: 64 } }), t.start('pidB', { limits: { pids: 64 } })]);
      const r = await shIn(a, 'i=0; while [ $i -lt 300 ]; do sleep 60 & i=$((i+1)); done; wait', 20_000);
      expect(r.stderr).toMatch(/Cannot fork|Resource temporarily unavailable/i);
      expect(await healthy(b)).toBe(true);
      const ev = await shIn(b, 'cat /sys/fs/cgroup/pids.events');
      expect(ev.stdout.trim()).toBe('max 0');                             // B never came near its limit
      await a.copyOut();                                                  // ends the stage: kills what the job left running
      const left = await shIn(a, 'ps -u 1001 -o comm= | grep -c sleep; cat /sys/fs/cgroup/pids.events');
      expect(left.stdout.split('\n')[0].trim()).toBe('0');
      expect(left.stdout).toMatch(/max [1-9]/);                           // the limit was hit
      expect(await healthy(a)).toBe(true);
    });

    it('processes: a fork bomb that never stops is stopped at its time limit; a second job carries on', async () => {
      const [a, b] = await Promise.all([t.start('bombA', { limits: { pids: 64 } }), t.start('bombB', { limits: { pids: 64 } })]);
      const t0 = Date.now();
      const r = await a.run(['bash', '-c', 'while true; do sleep 60 & done 2>/dev/null'], { timeoutMs: 5_000 });   // bash, unlike dash, keeps going when a fork fails
      expect(r.timedOut).toBe(true);
      expect(Date.now() - t0).toBeLessThan(60_000);
      expect(await healthy(b)).toBe(true);
      // Either every process was killed and the container carries on, or (no slot could be had even for the
      // kill) the host destroyed the container: the offender is stopped either way.
      if (inspect(a.name)) {
        const left = await shIn(a, 'ps -u 1001 -o comm= | grep -c sleep');
        expect(left.stdout.trim()).toBe('0');
        expect(await healthy(a)).toBe(true);
        console.log(`REQ-TECH-43 endless fork bomb: every job process killed at the time limit in ${Date.now() - t0} ms; the container carries on`);
      } else {
        const e = await a.run(['true'], { timeoutMs: 5000 }).then(() => null, (err) => err);
        expect((e as HostError).code).toBe('gone');
        console.log(`REQ-TECH-43 endless fork bomb: no slot for the kill, so the host destroyed the container (${Date.now() - t0} ms)`);
      }
    });

    it('disk: filling the work folder, /tmp or /dev/shm stops at their size; a second job\'s work folder is unaffected', async () => {
      const lim = { workDiskMb: 16, tmpDiskMb: 16, shmMb: 16, memoryMb: 512 };
      const [a, b] = await Promise.all([t.start('diskA', { limits: lim }), t.start('diskB', { limits: lim })]);
      for (const dir of [a.workDir, '/tmp', '/dev/shm']) {
        const r = await shIn(a, `dd if=/dev/zero of=${dir}/fill bs=1M count=64 2>&1; echo "exit=$?"; du -m ${dir}/fill | cut -f1`);
        expect(r.stdout, dir).toMatch(/No space left on device/);
        expect(r.stdout, dir).toMatch(/exit=1/);
        expect(Number(r.stdout.trim().split('\n').pop()), dir).toBeLessThanOrEqual(16);
      }
      const w = await shIn(b, `dd if=/dev/zero of=${b.workDir}/ok bs=1M count=8 2>&1; echo "exit=$?"`);
      expect(w.stdout).toMatch(/exit=0/);
      expect(await healthy(b)).toBe(true);
    });

    it('time: a command over its limit is stopped, with every process it started, even ones that left its group', async () => {
      const c = await t.start('time');
      const t0 = Date.now();
      const r = await shIn(c, 'setsid sh -c "sleep 300" & (sleep 300 &) ; nohup sleep 300 >/dev/null 2>&1 & echo started; sleep 300', 2_000);
      const took = Date.now() - t0;
      expect(r.timedOut).toBe(true);
      expect(r.exitCode).toBeNull();
      expect(r.stdout.trim()).toBe('started');
      expect(took).toBeLessThan(10_000);
      const ps = await shIn(c, 'ps -u 1001 -o comm= | grep -c sleep');
      expect(ps.stdout.trim()).toBe('0');
      expect(await healthy(c)).toBe(true);
      console.log(`REQ-TECH-43 a 2 s command limit stopped a 300 s command and its escaped children in ${took} ms`);
    });

    it('time: when the total time is up the container ends by itself and is deleted, and the control plane is told it is gone', async () => {
      const c = await t.start('lifetime', { limits: { maxSeconds: 4 } });
      const hold = shIn(c, 'sleep 60', 30_000);
      const t0 = Date.now();
      let r: unknown;
      try { r = await hold; } catch (e) { r = e; }
      const took = Date.now() - t0;
      expect(took).toBeLessThan(12_000);
      // gone: the running command ended when the container did
      if (r instanceof HostError) expect(r.code).toBe('gone');
      else expect((r as { exitCode: number | null }).exitCode).not.toBe(0);
      for (let i = 0; i < 20 && inspect(c.name); i++) await new Promise((res) => setTimeout(res, 250));
      expect(inspect(c.name)).toBeNull();
      const e = await c.run(['true'], { timeoutMs: 5000 }).then(() => null, (err) => err);
      expect(e).toBeInstanceOf(HostError);
      expect((e as HostError).code).toBe('gone');
      console.log(`REQ-TECH-43 total time 4 s: the container ended ${took} ms after a 60 s command started`);
    });

    it('processor: a busy job is held to its share (measured, not only configured)', async () => {
      const c = await t.start('cpu', { limits: { cpus: 0.5 } });
      const r = await nodeIn(c, `
        import { Worker } from 'node:worker_threads';
        const code = 'const e = Date.now() + 3000; while (Date.now() < e) {}';
        const t0 = process.cpuUsage(); const w0 = Date.now();
        await Promise.all([0, 1].map(() => new Promise((res) => new Worker(code, { eval: true }).on('exit', res))));
        const u = process.cpuUsage(t0); console.log(JSON.stringify({ cpuMs: (u.user + u.system) / 1000, wallMs: Date.now() - w0 }));`, 60_000);
      const { cpuMs, wallMs } = JSON.parse(r.stdout.trim());
      // two threads spinning for 3 s of wall time each would use about 6 s of processor without a limit
      expect(cpuMs / wallMs).toBeLessThan(0.8);
      console.log(`REQ-TECH-43 cpus 0.5: ${Math.round(cpuMs)} ms of processor in ${wallMs} ms (${(cpuMs / wallMs).toFixed(2)} cores)`);
    });
  });

  describe('limits by stage', () => {
    it('a container started for a stage takes that stage\'s own limits first (JOB_<STAGE>_<NAME>), then the general ones', async () => {
      const keep = { a: process.env.JOB_RENDER_CPUS, b: process.env.JOB_RENDER_MAX_SECONDS, c: process.env.JOB_RENDER_MEMORY_MB };
      process.env.JOB_RENDER_CPUS = '1.25'; process.env.JOB_RENDER_MAX_SECONDS = '1234'; process.env.JOB_RENDER_MEMORY_MB = '3000';
      try {
        const cfg = hostConfig();
        const r = await t.start('stagerender', { stage: 'render' });
        const o = await t.start('stageother', { stage: 'scene_code' });
        const ri = inspect(r.name), oi = inspect(o.name);
        expect(ri.HostConfig.NanoCpus).toBe(1.25e9);
        expect(ri.HostConfig.Memory).toBe(3000 * 1048576);
        expect(ri.Config.Cmd).toEqual(['1234']);
        expect(ri.Config.Labels['viralfarm.stage']).toBe('render');
        expect(r.limits).toMatchObject({ cpus: 1.25, memoryMb: 3000, maxSeconds: 1234 });
        expect(oi.HostConfig.NanoCpus).toBe(cfg.limits.cpus * 1e9);           // another stage: the general limits
        expect(oi.Config.Cmd).toEqual([String(cfg.limits.maxSeconds)]);
        const bad = await t.start('stagebad', { stage: 'Render; rm' }).then(() => null, (e) => e);
        expect((bad as HostError).code).toBe('bad-input');
      } finally {
        for (const [k, v] of [['JOB_RENDER_CPUS', keep.a], ['JOB_RENDER_MAX_SECONDS', keep.b], ['JOB_RENDER_MEMORY_MB', keep.c]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    });
  });

  describe('copy-out is bounded by what the control plane will receive, not by what the container claims', () => {
    /** Runs `fn` while sampling this process's resident memory; returns its result (or error) and the growth in MiB. */
    async function measured<T>(fn: () => Promise<T>): Promise<{ value: T | null; error: HostError | null; growMb: number }> {
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
      try {
        const value = await fn();
        return { value, error: null, growMb: (peak - base) / 1048576 };
      } catch (e) {
        if (!(e instanceof HostError)) throw e;
        return { value: null, error: e, growMb: (peak - base) / 1048576 };
      } finally { clearInterval(timer); peak = Math.max(peak, process.memoryUsage().rss); }
    }
    const tmpDest = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vf-host-out-'));
    const STREAM_BOUND_MB = 48;   // copyOutTo: chunks in flight only, whatever the folder holds

    it('the largest allowed folder: copyOut holds at most the folder\'s size; copyOutTo holds almost nothing and writes every byte', async () => {
      const c = await t.start('bigout', { limits: { workDiskMb: 256, memoryMb: 1024 } });
      const mk = await shIn(c, 'for i in 1 2 3 4; do head -c 60M /dev/urandom > big$i.bin; done; mkdir s; seq 1 500 | while read n; do echo $n > s/$n; done; sha256sum big1.bin | cut -c1-64; du -sm . | cut -f1', 120_000);
      const [sum1, used] = mk.stdout.trim().split('\n');
      expect(Number(used)).toBeGreaterThan(235);
      const dest = tmpDest();
      try {
        const to = await measured(() => c.copyOutTo(dest, { stopProcesses: false }));
        expect(to.error).toBeNull();
        expect(to.value!.changed.size).toBe(504);
        expect(to.value!.changed.get('big1.bin')!.sha256).toBe(sum1);
        expect(crypto.createHash('sha256').update(fs.readFileSync(path.join(dest, 'big1.bin'))).digest('hex')).toBe(sum1);
        expect(to.growMb).toBeLessThan(STREAM_BOUND_MB);
        const mem = await measured(() => c.copyOut({ stopProcesses: false }));
        expect(mem.error).toBeNull();
        const bytes = [...mem.value!.changed.values()].reduce((n, b) => n + b.length, 0);
        expect(bytes).toBeGreaterThan(240 * 1048576);
        expect(mem.growMb).toBeLessThan(256 * 1.25 + 64);                  // the folder's size, plus slack
        console.log(`REQ-TECH-43 copy-out of a full 256 MiB work folder: copyOutTo grew the control plane by ${to.growMb.toFixed(1)} MiB, copyOut by ${mem.growMb.toFixed(1)} MiB (holding ${(bytes / 1048576).toFixed(0)} MiB)`);
      } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    }, 240_000);

    it('a sparse file whose apparent size is past the limit is refused at its header, using no memory, by both forms', async () => {
      const c = await t.start('sparse', { limits: { workDiskMb: 64 } });
      await shIn(c, 'echo keep > keep.txt; truncate -s 4G sparse.bin; du -k sparse.bin');
      const dest = tmpDest();
      try {
        for (const [label, fn] of [['copyOut', () => c.copyOut()], ['copyOutTo', () => c.copyOutTo(dest)]] as const) {
          const t0 = Date.now();
          const m = await measured(fn as () => Promise<unknown>);
          expect(m.error?.code, label).toBe('copy-out-too-large');
          expect(m.growMb, label).toBeLessThan(16);
          expect(Date.now() - t0, label).toBeLessThan(10_000);
          console.log(`REQ-TECH-43 4 GB sparse file, ${label}: ${m.error?.message}; growth ${m.growMb.toFixed(1)} MiB in ${Date.now() - t0} ms`);
        }
        expect(fs.readdirSync(dest)).toEqual([]);                          // nothing left behind by the refused copy
      } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    });

    it('a tar bomb (many sparse files, each under the per-file limit, together far past the total) is cut when the total is passed', async () => {
      const c = await t.start('bomb', { limits: { workDiskMb: 64 } });
      await shIn(c, 'for i in $(seq 1 40); do truncate -s 40M f$i.bin; done');
      const dest = tmpDest();
      try {
        const to = await measured(() => c.copyOutTo(dest));
        expect(to.error?.code).toBe('copy-out-too-large');
        expect(to.growMb).toBeLessThan(STREAM_BOUND_MB);
        expect(fs.readdirSync(dest)).toEqual([]);
        const mem = await measured(() => c.copyOut());
        expect(mem.error?.code).toBe('copy-out-too-large');
        expect(mem.growMb).toBeLessThan(64 + 32);                           // at most the total, which is the work folder's size
        console.log(`REQ-TECH-43 tar bomb of 40 x 40 MiB sparse files in a 64 MiB folder: copyOutTo +${to.growMb.toFixed(1)} MiB, copyOut +${mem.growMb.toFixed(1)} MiB, both refused`);
      } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    });

    it('a per-file limit (JOB_COPY_OUT_MAX_FILE_MB) refuses one large real file', async () => {
      const keep = process.env.JOB_COPY_OUT_MAX_FILE_MB;
      process.env.JOB_COPY_OUT_MAX_FILE_MB = '4';
      try {
        const c = await t.start('perfile', { limits: { workDiskMb: 64 } });
        await shIn(c, 'head -c 3M /dev/zero > ok.bin');
        expect((await c.copyOut()).changed.get('ok.bin')!.length).toBe(3 << 20);
        await shIn(c, 'head -c 5M /dev/zero > big.bin');
        const e = await c.copyOut().then(() => null, (err) => err);
        expect((e as HostError).code).toBe('copy-out-too-large');
        expect((e as HostError).message).toMatch(/big\.bin/);
      } finally { if (keep === undefined) delete process.env.JOB_COPY_OUT_MAX_FILE_MB; else process.env.JOB_COPY_OUT_MAX_FILE_MB = keep; }
    });

    it('millions of tiny files: the work folder itself stops at its file limit, and copy-out stays small', async () => {
      const c = await t.start('tiny', { limits: { workFiles: 20_000 } });
      const r = await shIn(c, 'mkdir d && cd d && seq 1 50000 | xargs touch 2>&1 | tail -1; ls | wc -l', 120_000);
      expect(r.stdout).toMatch(/No space left on device/);
      const made = Number(r.stdout.trim().split('\n').pop());
      expect(made).toBeLessThan(20_000);
      const m = await measured(() => c.copyOut());
      expect(m.error).toBeNull();
      expect(m.value!.changed.size).toBe(made);
      expect(m.growMb).toBeLessThan(64);
      console.log(`REQ-TECH-43 file limit 20,000: the job made ${made} before "No space left on device"; copy-out +${m.growMb.toFixed(1)} MiB`);
    }, 180_000);

    it('a file that grows while it is read (processes left running) never brings back more than the limit, and memory stays bounded', async () => {
      const c = await t.start('grow', { limits: { workDiskMb: 128 } });
      c.run(['sh', '-c', 'while :; do head -c 1M /dev/zero >> grow.bin || truncate -s 0 grow.bin; done'], { timeoutMs: 60_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
      const dest = tmpDest();
      try {
        for (let i = 0; i < 3; i++) {
          const to = await measured(() => c.copyOutTo(dest, { stopProcesses: false }));
          const mem = await measured(() => c.copyOut({ stopProcesses: false }));
          for (const [label, m, size] of [['copyOutTo', to, to.value?.changed.get('grow.bin')?.size], ['copyOut', mem, mem.value?.changed.get('grow.bin')?.length]] as const) {
            // either tar noticed the change and the copy failed, or it read a size it had declared, under the limit
            if (m.error) expect(['copy-out-failed', 'copy-out-too-large'], `${label}: ${m.error.message}`).toContain(m.error.code);
            else expect(size ?? 0, label).toBeLessThanOrEqual(128 * 1048576);
            expect(m.growMb, label).toBeLessThan(label === 'copyOutTo' ? STREAM_BOUND_MB : 128 + 64);
          }
        }
      } finally { fs.rmSync(dest, { recursive: true, force: true }); }
    }, 180_000);

    it('the count limit and the per-file limit hold in the reader itself, on a crafted stream fed in small pieces', () => {
      const files = new Map<string, Buffer>(Array.from({ length: 5 }, (_, i) => [`f${i}`, Buffer.alloc(100, i)] as [string, Buffer]));
      const archive = packTar(files);
      const feed = (lim: Partial<CopyOutLimits>) => {
        const got: string[] = [];
        const s = new StrictTarStream({ maxTotalBytes: 1e9, maxFileBytes: 1e9, maxFiles: 1e9, maxNameBytes: 1e9, ...lim }, (name) => ({ write: () => {}, end: () => { got.push(name); } }));
        for (let i = 0; i < archive.length; i += 7) s.push(archive.subarray(i, i + 7));
        s.finish();
        return got;
      };
      expect(feed({})).toEqual(['f0', 'f1', 'f2', 'f3', 'f4']);
      expect(() => feed({ maxFiles: 3 })).toThrow(/more than 3 files/);
      expect(() => feed({ maxFileBytes: 99 })).toThrow(/more than 99 bytes/);
      expect(() => feed({ maxTotalBytes: 450 })).toThrow(/more than 450 bytes/);
      expect(() => feed({ maxNameBytes: 8 })).toThrow(/names take more than 8 bytes/);
      const cut = new StrictTarStream({ maxTotalBytes: 1e9, maxFileBytes: 1e9, maxFiles: 1e9, maxNameBytes: 1e9 }, () => ({ write: () => {}, end: () => {} }));
      cut.push(archive.subarray(0, 700));
      expect(() => cut.finish()).toThrow(/ended early/);
    });
  });
});
