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
import { HostError, hostConfig } from '../lib/host';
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

    it('memory: a job that allocates past its limit is killed; its container and a second job carry on', async () => {
      const [a, b] = await Promise.all([t.start('memA', { limits: { memoryMb: 256 } }), t.start('memB', { limits: { memoryMb: 256 } })]);
      const t0 = Date.now();
      const r = await a.run(['node', '-e', 'const k=[]; for(;;){ k.push(Buffer.alloc(32<<20, 1)); }'], { timeoutMs: 60_000 });
      expect(r.timedOut).toBe(false);
      expect(r.exitCode).toBe(137);                                       // SIGKILL from the kernel's out-of-memory killer
      expect(Date.now() - t0).toBeLessThan(30_000);
      const events = await shIn(a, 'grep -E "^oom_kill " /sys/fs/cgroup/memory.events');
      expect(Number(events.stdout.trim().split(' ')[1])).toBeGreaterThanOrEqual(1);
      expect(await healthy(a)).toBe(true);
      expect(await healthy(b)).toBe(true);
      const be = await shIn(b, 'grep -E "^oom_kill " /sys/fs/cgroup/memory.events');
      expect(be.stdout.trim()).toBe('oom_kill 0');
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
});
