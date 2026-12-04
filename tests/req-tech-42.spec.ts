// REQ-TECH-42: the container holds no database password, no storage key and no provider key. Anything paid
// is asked for through the control plane, which holds the keys.
// RTM: inside a job's container no environment variable or file holds a database, storage or provider
// credential.
// How: realistic credentials are planted in this test's own environment (the control plane's), a job's
// container is started the normal way, and from inside it, as the job's code, every process's environment
// and command line, the writable places and the files Docker adds, the image's own files (by credential
// shape) and the container's settings as `docker inspect` shows them are searched. Then each way of passing
// a credential by mistake (start env, a variable named like one, a value shaped like one, a command
// argument, a command's env or input, a file copied in) is shown to be refused before anything starts.
// The second half of the requirement (paid calls go through the control plane's gateway) is not tested
// here: it belongs to the gateway, which is not built.
// Needs Docker and the worker image; skipped, saying why, when either is missing.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { HostError, startArgs, hostConfig, findSecret, checkImage, type FileSet } from '../lib/host';
import { hostSkipReason, testHost, shIn, inspect, removeTestContainers, testContainers, rand, TEST_IMAGE } from './helpers/host-docker';

const skip = hostSkipReason();
if (skip) console.warn(`REQ-TECH-42: ${skip}`);

/** Credentials as the control plane would hold them (all random, all shaped like the real thing). */
const PLANTED: Record<string, string> = {
  DATABASE_URL: `postgres://postgres:${rand(20)}@db.${rand(12).toLowerCase()}.supabase.co:5432/postgres`,
  SUPABASE_SERVICE_ROLE_KEY: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIi${rand(30)}.${rand(43)}`,
  SUPABASE_SECRET_KEY: `sb_secret_${rand(32)}`,
  ANTHROPIC_API_KEY: `sk-ant-api03-${rand(80)}`,
  OPENAI_API_KEY: `sk-proj-${rand(48)}`,
  ELEVENLABS_API_KEY: rand(32).toLowerCase(),
  AWS_ACCESS_KEY_ID: `AKIA${rand(16).toUpperCase().replace(/[^A-Z0-9]/g, 'Q')}`,
  AWS_SECRET_ACCESS_KEY: rand(40),
  STORAGE_S3_SECRET: rand(40),
  STRIPE_SECRET_KEY: `sk_live_${rand(32)}`,
  STORAGE_SERVICE_KEY: `-----BEGIN PRIVATE KEY-----\nMIIE${rand(60)}\n-----END PRIVATE KEY-----`,
};
const saved: Record<string, string | undefined> = {};
const files = (o: Record<string, string>): FileSet => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]));

/** Every planted value (and its tell-tale middle, in case of encoding) found in `text`, by name. */
function leaks(text: string): string[] {
  const hits: string[] = [];
  for (const [name, v] of Object.entries(PLANTED)) {
    const core = v.length > 24 ? v.slice(Math.floor(v.length / 2) - 8, Math.floor(v.length / 2) + 8) : v;
    if (text.includes(v) || text.includes(core) || text.includes(Buffer.from(v).toString('base64'))) hits.push(name);
  }
  return hits;
}

describe.skipIf(!!skip)('REQ-TECH-42 a job container holds no credential', () => {
  const t = testHost();
  beforeAll(() => {
    removeTestContainers();
    for (const [k, v] of Object.entries(PLANTED)) { saved[k] = process.env[k]; process.env[k] = v; }
  });
  afterEach(async () => { await t.destroyAll(); });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    removeTestContainers();
  });

  it('from inside: no process environment, command line, written place, Docker-added file or image file holds a credential', async () => {
    const c = await t.start('creds', { env: { JOB_STAGE: 'scene_code' } });
    await c.copyIn(files({ 'film.js': 'export default {};\n' }));
    // every process's environment and command line, and what the job's shell itself sees
    const procs = await shIn(c, `env; for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null; tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done; ps auxwwe`);
    expect(procs.exitCode).toBe(0);
    expect(leaks(procs.stdout)).toEqual([]);
    // the environment holds only the image's settings, HOME, and what was passed: names checked one by one
    const env = (await shIn(c, 'env')).stdout.trim().split('\n').map((l) => l.split('=')[0]).sort();
    expect(env).toEqual(['ENGINE_BROWSER', 'HOME', 'HOSTNAME', 'JOB_STAGE', 'LANG', 'LC_ALL', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH', 'PWD', 'WORKER_BASE_IMAGE'].sort());
    // everything writable or added at start (the work folder, scratch, shared memory, the files Docker writes)
    const writable = await shIn(c, `for f in $(find ${c.workDir} /tmp /dev/shm /run /etc/hosts /etc/hostname /etc/resolv.conf -xdev -type f 2>/dev/null); do echo "== $f"; cat "$f"; done`);
    expect(leaks(writable.stdout)).toEqual([]);
    expect(writable.stdout).toContain(`== ${c.workDir}/film.js`);
    // the image's own files, searched by credential shape (the planted values cannot be in an image built
    // before them; a key baked into the image would be): text files under the app, home folders, /etc, /opt
    const shapes = await shIn(c, `grep -rIlE 'postgres(ql)?://[^:/ ]+:[^@/ ]+@|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-(ant|proj)-[A-Za-z0-9_-]{20}|sb_secret_|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\\.eyJ' /app /home /root /etc /opt /var /tmp ${c.workDir} 2>/dev/null; echo end`, 180_000);
    const hits = shapes.stdout.trim().split('\n').filter((l) => l !== 'end');
    // the only accepted hits are libraries' own documentation and test data, listed here so a new one fails
    const known = hits.filter((f) => /^\/app\/node_modules\/(pg[^/]*|pg-connection-string|playwright-core|zod)\//.test(f) || /^\/etc\/ssl\//.test(f));
    expect(hits.filter((f) => !known.includes(f)), 'files in the image holding something shaped like a credential').toEqual([]);
    // no .env file anywhere it could be read
    expect((await shIn(c, `find / -xdev \\( -name '.env' -o -name '.env.*' -o -name '*.pem' -path '/app/*' \\) 2>/dev/null | grep -v node_modules; echo end`)).stdout.trim()).toBe('end');
  }, 240_000);

  it('the container\'s settings, as the host shows them, hold no credential and only the variables passed', async () => {
    const c = await t.start('inspect', { env: { JOB_STAGE: 'timeline' } });
    const info = inspect(c.name);
    expect(leaks(JSON.stringify(info))).toEqual([]);
    expect(findSecret(JSON.stringify(info), {})).toBeNull();            // no credential shape either
    const envNames = (info.Config.Env as string[]).map((e) => e.split('=')[0]).sort();
    expect(envNames).toEqual(['ENGINE_BROWSER', 'HOME', 'JOB_STAGE', 'LANG', 'LC_ALL', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH', 'WORKER_BASE_IMAGE'].sort());
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(info.Mounts).toEqual([]);
    const image = JSON.parse(execFileSync('docker', ['image', 'inspect', TEST_IMAGE]).toString())[0];
    expect(leaks(JSON.stringify(image))).toEqual([]);
    for (const e of image.Config.Env as string[]) expect(e.split('=')[0]).not.toMatch(/KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/);
    // every -e the host passes is NAME=value: never a bare NAME, which would copy the control plane's own value
    const args = startArgs('n', 'j', TEST_IMAGE, hostConfig().limits, hostConfig(), [['JOB_STAGE', 'x']]);
    args.forEach((a, i) => { if (a === '-e' || a === '--env') expect(args[i + 1]).toMatch(/^[A-Za-z_][A-Za-z0-9_]*=/); });
    expect(args).not.toContain('--env-file');
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(args).not.toContain('--mount');
  });

  describe('a credential passed by mistake is refused before anything starts or runs', () => {
    it('in the start environment: by name, by the control plane\'s value, by shape, or as a bare name', async () => {
      const before = testContainers().length;
      for (const [label, env, code] of [
        ['a key by name', { OPENAI_API_KEY: 'anything-at-all' }, 'secret-refused'],
        ['the database URL by name', { DATABASE_URL: 'postgres://x' }, 'secret-refused'],
        ['the control plane\'s value under a harmless name', { NOTE: PLANTED.ELEVENLABS_API_KEY }, 'secret-refused'],
        ['the storage secret inside a longer value', { CONFIG: `region=eu;s=${PLANTED.STORAGE_S3_SECRET};x=1` }, 'secret-refused'],
        ['a URL with a password that the control plane does not hold', { UPSTREAM: 'postgres://admin:hunter2hunter2@10.0.0.5/prod' }, 'secret-refused'],
        ['a private key', { CERT: '-----BEGIN RSA PRIVATE KEY-----\nMIIB' }, 'secret-refused'],
        ['a provider key shape', { X: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' }, 'secret-refused'],
        ['a bare name (would pass the control plane\'s own value through)', { SUPABASE_URL: undefined as unknown as string }, 'bad-input'],
      ] as const) {
        const e = await t.start('mistake', { env: env as Record<string, string> }).then(() => null, (err) => err);
        expect(e, label).toBeInstanceOf(HostError);
        expect((e as HostError).code, label).toBe(code);
        expect(leaks((e as Error).message), `${label}: the error does not repeat the value`).toEqual([]);
      }
      expect(testContainers().length).toBe(before);                      // nothing was started
    });

    it('in a command, its environment or its input, or in a file copied in', async () => {
      const c = await t.start('mistake2');
      const refused = async (p: Promise<unknown>, label: string) => {
        const e = await p.then(() => null, (err) => err);
        expect(e, label).toBeInstanceOf(HostError);
        expect((e as HostError).code, label).toBe('secret-refused');
      };
      await refused(c.run(['curl', '-H', `Authorization: Bearer ${PLANTED.ANTHROPIC_API_KEY}`], { timeoutMs: 5000 }), 'argument');
      await refused(c.run(['true'], { timeoutMs: 5000, env: { ELEVENLABS_API_KEY: 'x' } }), 'env by name');
      await refused(c.run(['true'], { timeoutMs: 5000, env: { V: PLANTED.SUPABASE_SERVICE_ROLE_KEY } }), 'env by value');
      await refused(c.run(['cat'], { timeoutMs: 5000, stdin: `key=${PLANTED.AWS_SECRET_ACCESS_KEY}` }), 'stdin');
      await refused(c.copyIn(files({ 'config.json': JSON.stringify({ db: PLANTED.DATABASE_URL }) })), 'file content');
      await refused(c.copyIn(files({ 'id_rsa': '-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn' })), 'key file');
      const after = await shIn(c, `ls -A ${c.workDir} | wc -l`);
      expect(after.stdout.trim()).toBe('0');                             // nothing was copied in
    });
  });

  describe('the image itself is checked before a container starts', () => {
    const built: string[] = [];
    const build = (name: string, dockerfile: string) => {
      const tag = `vf-test-host-img-${name}:${process.pid}`;
      const b = spawnSync('docker', ['build', '-q', '-t', tag, '-'], { input: `FROM ${TEST_IMAGE}\n${dockerfile}\n`, encoding: 'utf8', timeout: 180_000 });
      expect(b.status, b.stderr).toBe(0);
      built.push(tag);
      return tag;
    };
    afterAll(() => { if (built.length) spawnSync('docker', ['rmi', '-f', ...built], { encoding: 'utf8' }); });
    const refused = async (image: string, label: string, why: RegExp) => {
      const before = testContainers().length;
      const e = await t.start('img', { image }).then(() => null, (err) => err);
      expect(e, label).toBeInstanceOf(HostError);
      expect((e as HostError).code, label).toBe('secret-refused');
      expect((e as HostError).message, label).toMatch(why);
      expect(leaks((e as Error).message), `${label}: the error does not repeat the value`).toEqual([]);
      expect(testContainers().length, label).toBe(before);
    };

    it('the real worker image passes the check', async () => {
      await expect(checkImage(TEST_IMAGE)).resolves.toBeUndefined();
    });

    it('a credential in the image\'s environment, under a harmless name, in a label, or in a build step is refused', async () => {
      await refused(build('env', `ENV OPENAI_API_KEY=${PLANTED.OPENAI_API_KEY}`), 'a key by name', /OPENAI_API_KEY/);
      await refused(build('envval', `ENV UPSTREAM=postgres://admin:${PLANTED.STORAGE_S3_SECRET}@10.0.0.5/prod`), 'a password URL under a harmless name', /URL with a password|STORAGE_S3_SECRET/);
      await refused(build('label', `LABEL note="${PLANTED.ANTHROPIC_API_KEY}"`), 'a label', /label note/);
      await refused(build('arg', `ARG STRIPE_SECRET_KEY=${PLANTED.STRIPE_SECRET_KEY}\nRUN test -n "$STRIPE_SECRET_KEY"`), 'a build argument used in a step', /build history/);
    }, 300_000);

    it('NOT checked (documented gap): a credential only inside a file in a layer, written by a step whose command line does not show it', async () => {
      // the value is assembled inside the step, so neither the settings nor the history show it; only a scan
      // of the image's files would (lib/host/index.ts, item 6: that belongs to the image's own test)
      const tag = build('layer', `RUN printf '%s%s' 'sk-ant-api03-' "$(head -c 30 /dev/urandom | base64 | tr -dc A-Za-z0-9)" > /app/.leaked-key`);
      const c = await t.start('img-layer', { image: tag });
      const r = await shIn(c, 'cat /app/.leaked-key');
      expect(r.stdout).toMatch(/^sk-ant-api03-/);
      console.log('REQ-TECH-42 documented gap: a key in a layer file, invisible in the settings and history, is not caught at start');
    }, 300_000);
  });
});
