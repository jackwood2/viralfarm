// Verifier's attacks (day 2, slice E) on the REAL Supabase project: the database through the Data API, GraphQL,
// Realtime and SQL as its real roles; the poolers; Storage and its signed links. SKIPPED unless SUPABASE_REMOTE_TESTS=1.
//
// Needs SUPABASE_URL, SUPABASE_ANON_KEY (publishable), SUPABASE_SERVICE_ROLE_KEY (secret) and SUPABASE_DB_URL (the
// session pooler). Load only those:
//   (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/supabase-verify6-remote.spec.ts)
//
// What it makes, and removes afterwards (and checks it is gone): two Auth users vf-v6-test-<hex>-a/b@example.com (made
// confirmed with the admin API), one row in public.creators for user B (removed in afterAll), two private buckets
// vf-test-v6a-<hex> and vf-test-v6b-<hex> with a few small objects. It never writes to the product's bucket (only tries
// to, as a visitor and a creator, and checks it stayed empty). SQL that could change something runs in a transaction
// that is rolled back. On the transaction pooler it sets a role and a claim at session level ON PURPOSE (to show that
// another client sees them) and resets both. Nothing secret is printed: errors have the project's host and keys
// replaced by <project>.
//
// "FAULT (severity) ..." fails now; "RISK ..." passes and records a weakness; plain titles hold.
import pg from 'pg';
import https from 'node:https';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { SupabaseProjectStore } from '../lib/projects';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const EMAIL_PREFIX = 'vf-v6-test-';
const BUCKET_PREFIX = 'vf-test-v6';
const PRODUCT_BUCKET = 'project-files';

const cfg = () => {
  const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL'].filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`SUPABASE_REMOTE_TESTS=1 needs ${missing.join(', ')}`);
  return {
    url: (process.env.SUPABASE_URL as string).replace(/\/+$/, ''),
    publishable: process.env.SUPABASE_ANON_KEY as string,
    secret: process.env.SUPABASE_SERVICE_ROLE_KEY as string,
    db: process.env.SUPABASE_DB_URL as string,
  };
};

function scrub(s: string): string {
  if (!ON) return s;
  const c = cfg();
  const words = new Set<string>([c.publishable, c.secret]);
  for (const u of [c.url, c.db]) {
    try {
      const p = new URL(u);
      words.add(p.hostname);
      if (p.password) { words.add(p.password); words.add(decodeURIComponent(p.password)); }
      if (p.username) words.add(p.username);
      for (const part of [...p.hostname.split('.'), ...p.username.split('.')]) if (/^[a-z0-9]{16,}$/.test(part)) words.add(part);
    } catch { /* not a URL */ }
  }
  let out = s;
  for (const w of [...words].filter((w) => w.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(w).join('<project>');
  return out;
}
const scrubbed = <T>(fn: () => Promise<T>) => async () => {
  try {
    return await fn();
  } catch (e) {
    const err = e as Error;
    const clean = new Error(scrub(err?.message ?? String(e)));
    clean.stack = scrub(err?.stack ?? '');
    throw clean;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------
type Who = 'anon' | 'service' | { token: string };
interface Reply { status: number; text: string; json: any; code?: string; headers: Headers }
async function call(who: Who, method: string, p: string, body?: unknown, extra: Record<string, string> = {}): Promise<Reply> {
  const c = cfg();
  const headers: Record<string, string> = { ...extra };
  if (who === 'service') { headers.apikey = c.secret; headers.authorization = `Bearer ${c.secret}`; }
  else { headers.apikey = c.publishable; if (who !== 'anon') headers.authorization = `Bearer ${who.token}`; }
  let payload: string | Buffer | undefined;
  if (Buffer.isBuffer(body)) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(c.url + p, { method, headers, body: payload as BodyInit | undefined });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const inner = Number(json?.statusCode);
  const status = r.status === 400 && Number.isFinite(inner) && inner > 0 ? inner : r.status;
  return { status, text, json, code: json && typeof json === 'object' && !Array.isArray(json) ? json.code : undefined, headers: r.headers };
}

/** A GET whose path is sent exactly as written (fetch would resolve `..` and change encodings). */
function rawGet(pathAndQuery: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Buffer }> {
  const u = new URL(cfg().url);
  return new Promise((ok, fail) => {
    const req = https.request({ host: u.hostname, port: 443, method: 'GET', path: pathAndQuery, headers: { host: u.hostname, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

const b64u = (x: unknown) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const jwtParts = (t: string) => { const [h, p, s] = t.split('.'); return { header: JSON.parse(Buffer.from(h, 'base64url').toString()), payload: JSON.parse(Buffer.from(p, 'base64url').toString()), sig: s }; };

async function createUser(tag: string): Promise<{ id: string; token: string }> {
  const email = `${EMAIL_PREFIX}${tag}@example.com`;
  const password = randomBytes(18).toString('base64url');
  const made = await call('service', 'POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
  if (made.status !== 200 || !made.json?.id) throw new Error(`could not make an Auth user: ${made.status}`);
  const signed = await call('anon', 'POST', '/auth/v1/token?grant_type=password', { email, password });
  if (signed.status !== 200) throw new Error(`could not sign the Auth user in: ${signed.status}`);
  return { id: made.json.id, token: signed.json.access_token };
}

async function testUsers(): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = [];
  for (let page = 1; page < 50; page++) {
    const r = await call('service', 'GET', `/auth/v1/admin/users?page=${page}&per_page=200`);
    const users: { id: string; email?: string }[] = r.json?.users ?? [];
    for (const u of users) if (u.email?.startsWith(EMAIL_PREFIX) && u.email.endsWith('@example.com')) out.push({ id: u.id, email: u.email });
    if (users.length < 200) break;
  }
  return out;
}

async function testBuckets(): Promise<string[]> {
  const r = await call('service', 'GET', '/storage/v1/bucket');
  if (r.status !== 200) throw new Error(`could not list buckets: ${r.status}`);
  return (r.json as { id: string }[]).map((b) => b.id).filter((id) => id.startsWith(BUCKET_PREFIX));
}

async function removeBucket(bucket: string): Promise<void> {
  const store = new SupabaseProjectStore({ url: cfg().url, secretKey: cfg().secret, bucket });
  for (;;) {
    const names = await store.listAll('');
    if (!names.length) break;
    await store.deleteMany(names);
  }
  const d = await call('service', 'DELETE', `/storage/v1/bucket/${bucket}`);
  if (d.status !== 200) throw new Error(`could not remove a test bucket: ${d.status}`);
}

function client(port?: string): pg.Client {
  const u = new URL(cfg().db);
  if (port) u.port = port;
  const c = new pg.Client({ connectionString: u.toString(), ssl: { rejectUnauthorized: false } });
  c.on('error', () => {});
  return c;
}

// ---------------------------------------------------------------------------------------------------------------
describe.skipIf(!ON)('slice E attacks on the real Supabase project', () => {
  const tag = randomBytes(4).toString('hex');
  const bucketA = `${BUCKET_PREFIX}a-${tag}`;
  const bucketB = `${BUCKET_PREFIX}b-${tag}`;
  let A: { id: string; token: string };
  let B: { id: string; token: string };
  let storeA: SupabaseProjectStore;
  let storeB: SupabaseProjectStore;
  let bCreatorId: string | null = null;
  const P1 = randomUUID();
  const P2 = randomUUID();
  const k1 = `projects/${P1}/video/${randomUUID()}.mp4`;
  const k1x = `${k1}x`;
  const k2 = `projects/${P2}/video/${randomUUID()}.mp4`;
  const bytes1 = Buffer.from(`video one ${randomUUID()}`);
  const bytes2 = Buffer.from(`video two ${randomUUID()}`);

  beforeAll(scrubbed(async () => {
    // what an earlier run that died left
    for (const b of await testBuckets()) await removeBucket(b);
    for (const u of await testUsers()) await call('service', 'DELETE', `/auth/v1/admin/users/${u.id}`);
    A = await createUser(`${tag}-a`);
    B = await createUser(`${tag}-b`);
    const c = cfg();
    for (const b of [bucketA, bucketB]) await SupabaseProjectStore.ensurePrivateBucket({ url: c.url, secretKey: c.secret, bucket: b }, { fileSizeLimit: 1024 * 1024 });
    storeA = new SupabaseProjectStore({ url: c.url, secretKey: c.secret, bucket: bucketA });
    storeB = new SupabaseProjectStore({ url: c.url, secretKey: c.secret, bucket: bucketB });
    await storeA.put(k1, { bytes: bytes1 });
    await storeA.put(k1x, { bytes: Buffer.from('sibling') });
    await storeA.put(k2, { bytes: bytes2 });
    await storeB.put(k1, { bytes: Buffer.from('bucket b, same key') });
  }), 120_000);

  afterAll(scrubbed(async () => {
    const own = client();
    await own.connect();
    try {
      if (bCreatorId) await own.query(`delete from public.creators where id = $1`, [bCreatorId]);
      const left = await own.query(`select count(*)::int n from public.creators where user_id = any($1::uuid[])`, [[A?.id, B?.id].filter(Boolean)]);
      expect(left.rows[0].n).toBe(0);
    } finally {
      await own.end();
    }
    for (const b of await testBuckets()) await removeBucket(b);
    for (const u of await testUsers()) await call('service', 'DELETE', `/auth/v1/admin/users/${u.id}`);
    expect(await testBuckets()).toEqual([]);
    expect(await testUsers()).toEqual([]);
    const pb = await call('service', 'POST', `/storage/v1/object/list-v2/${PRODUCT_BUCKET}`, { prefix: '', limit: 10 });
    expect(pb.json?.objects ?? []).toEqual([]);
    console.log(`[verify6-remote] cleaned up: test buckets 0, test users 0, creators rows of the test users 0, product bucket objects 0`);
  }), 120_000);

  // -------------------------------------------------------------------------------------------------------------
  // Data API, GraphQL, Realtime, Auth
  // -------------------------------------------------------------------------------------------------------------
  it('a creator cannot filter, order or embed by a column or table it may not read (no side channel on costs, rates or leases)', scrubbed(async () => {
    const tries: [string, string][] = [
      ['filter on provider cost', '/rest/v1/credit_entries?select=id&provider_cost_usd_micros=gt.0'],
      ['order by provider cost', '/rest/v1/credit_entries?select=id&order=provider_cost_usd_micros.desc'],
      ['filter on a rate', '/rest/v1/credit_entries?select=id&credit_covers_usd_micros=gt.0'],
      ['filter on a lease token', '/rest/v1/projects?select=id&lease_token=not.is.null'],
      ['filter on a turn cost', '/rest/v1/project_turns?select=id&cost_usd_micros=gt.0'],
      ['or-filter hiding a cost', '/rest/v1/credit_entries?select=id&or=(provider_cost_usd_micros.gt.0,id.is.null)'],
      ['embed the accounts table', '/rest/v1/credit_entries?select=id,credit_accounts(*)'],
      ['embed the agent record', '/rest/v1/projects?select=id,project_sessions(*)'],
      ['embed the command record', '/rest/v1/projects?select=id,project_commands(*)'],
      ['aggregate', '/rest/v1/credit_entries?select=micro_credits.sum()'],
    ];
    const seen: string[] = [];
    for (const who of ['anon', { token: A.token }] as Who[]) {
      for (const [label, p] of tries) {
        const r = await call(who, 'GET', p);
        seen.push(`${who === 'anon' ? 'anon' : 'A'} ${label}: ${r.status} ${r.code ?? ''}`);
        expect(r.status, `${label}: ${r.text.slice(0, 160)}`).toBeGreaterThanOrEqual(400);
      }
    }
    console.log(`[verify6-remote] side channels refused: ${seen.join('; ')}`);
  }));

  it('the schema listing, GraphQL and Realtime give a visitor and a creator nothing of ours', scrubbed(async () => {
    for (const who of ['anon', { token: A.token }] as Who[]) {
      const root = await call(who, 'GET', '/rest/v1/');
      expect(root.status).toBe(401); // "Secret API key required"
      const gql = await call(who, 'POST', '/graphql/v1', { query: '{__schema{types{name}}}' });
      expect(JSON.stringify(gql.json)).toMatch(/pg_graphql extension is not enabled/);
    }
    // Realtime: no table of ours is published, so a subscription to changes is refused
    const own = client();
    await own.connect();
    try {
      const pub = await own.query(`select schemaname, tablename from pg_publication_tables where pubname = 'supabase_realtime'`);
      expect(pub.rows).toEqual([]);
    } finally {
      await own.end();
    }
    const msgs = await realtimeJoin(A.token, 'credit_entries');
    expect(msgs.some((m) => m.event === 'system' && m.payload?.status === 'error' && m.payload?.extension === 'postgres_changes')).toBe(true);
    expect(msgs.some((m) => m.event === 'postgres_changes')).toBe(false);
  }));

  it('forged tokens are refused: alg none, signed with the publishable key, a real token with its subject or role changed', scrubbed(async () => {
    const real = jwtParts(A.token);
    const now = Math.floor(Date.now() / 1000);
    const payloadB = { ...real.payload, sub: B.id };
    const payloadSvc = { ...real.payload, role: 'service_role' };
    const forged = [
      ['alg none as B', `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(payloadB)}.`],
      ['HS256 with the publishable key, as service_role', (() => { const h = b64u({ alg: 'HS256', typ: 'JWT' }); const p = b64u({ ...payloadSvc, exp: now + 600 }); return `${h}.${p}.${createHmac('sha256', cfg().publishable).update(`${h}.${p}`).digest('base64url')}`; })()],
      ['A\'s token with the subject changed to B', `${A.token.split('.')[0]}.${b64u(payloadB)}.${real.sig}`],
      ['A\'s token with the role changed to service_role', `${A.token.split('.')[0]}.${b64u(payloadSvc)}.${real.sig}`],
    ];
    for (const [label, t] of forged) {
      const r = await call({ token: t }, 'GET', '/rest/v1/creators?select=id');
      expect(r.status, `${label}: ${r.status}`).toBe(401);
      const adm = await call({ token: t }, 'GET', '/auth/v1/admin/users');
      expect(adm.status, `${label} on the admin API`).toBeGreaterThanOrEqual(401);
    }
    // a real user token on the admin API
    expect((await call({ token: A.token }, 'GET', '/auth/v1/admin/users')).status).toBe(403);
    console.log(`[verify6-remote] user tokens are signed with ${real.header.alg}; 4 forgeries refused 401`);
  }));

  it('RISK (low): an Auth user deleted by the team still reads its own rows with the token it already holds, until the token expires; its creator row stays', scrubbed(async () => {
    const own = client();
    await own.connect();
    try {
      bCreatorId = (await own.query(`insert into public.creators (user_id) values ($1) returning id`, [B.id])).rows[0].id;
    } finally {
      await own.end();
    }
    const before = await call({ token: B.token }, 'GET', '/rest/v1/creators?select=id');
    expect(before.json).toEqual([{ id: bCreatorId }]);
    const del = await call('service', 'DELETE', `/auth/v1/admin/users/${B.id}`);
    expect(del.status).toBe(200);
    const after = await call({ token: B.token }, 'GET', '/rest/v1/creators?select=id');
    const authAfter = await call({ token: B.token }, 'GET', '/auth/v1/user');
    const exp = jwtParts(B.token).payload.exp - Math.floor(Date.now() / 1000);
    console.log(`[verify6-remote] after deleting user B: Data API ${after.status} ${JSON.stringify(after.json) === JSON.stringify([{ id: bCreatorId }]) ? '(its creator row)' : ''}; Auth /user ${authAfter.status}; the token has ${exp} s left`);
    expect(after.status).toBe(200);
    expect(after.json).toEqual([{ id: bCreatorId }]);
  }));

  // -------------------------------------------------------------------------------------------------------------
  // The poolers and the owner's connection (the back end's SUPABASE_DB_URL)
  // -------------------------------------------------------------------------------------------------------------
  it('RISK (medium): through the session pooler the back end is the owner (`postgres`): the role option is ignored, and the owner can do what service_role cannot, including switching every guard trigger off', scrubbed(async () => {
    const u = new URL(cfg().db);
    u.searchParams.set('options', '-c role=service_role');
    const withOpt = new pg.Client({ connectionString: u.toString(), ssl: { rejectUnauthorized: false } });
    await withOpt.connect();
    try {
      expect((await withOpt.query('select current_user u')).rows[0].u).toBe('postgres');
    } finally {
      await withOpt.end();
    }
    const own = client();
    await own.connect();
    try {
      const roles = (await own.query(`select rolname, rolbypassrls from pg_roles where rolname in ('postgres', 'service_role') order by 1`)).rows;
      expect(roles).toEqual([{ rolname: 'postgres', rolbypassrls: true }, { rolname: 'service_role', rolbypassrls: true }]);
      const extra = (await own.query(`
        select c.relname,
          array_remove(array[
            case when has_table_privilege('postgres', c.oid, 'DELETE') and not has_table_privilege('service_role', c.oid, 'DELETE') then 'delete' end,
            case when has_table_privilege('postgres', c.oid, 'UPDATE') and not has_table_privilege('service_role', c.oid, 'UPDATE') then 'update' end,
            case when has_table_privilege('postgres', c.oid, 'TRUNCATE') and not has_table_privilege('service_role', c.oid, 'TRUNCATE') then 'truncate' end], null) as owner_only,
          exists (select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal and t.tgtype & 8 = 8) as delete_guarded
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' order by 1`)).rows as { relname: string; owner_only: string[]; delete_guarded: boolean }[];
      const unguarded = extra.filter((r) => r.owner_only.includes('delete') && !r.delete_guarded).map((r) => r.relname);
      console.log(`[verify6-remote] the owner may delete/update/truncate where service_role may not on ${extra.filter((r) => r.owner_only.length).length} of ${extra.length} tables; with no guard trigger: ${unguarded.join(', ')}`);
      expect(unguarded).toContain('project_commands');
      // every guard is a trigger, and the owner may turn triggers off for its session (rolled back here)
      await own.query('begin');
      await own.query(`set local session_replication_role = replica`);
      expect((await own.query(`show session_replication_role`)).rows[0].session_replication_role).toBe('replica');
      await own.query('rollback');
      // service_role, set by the back end itself, is held to its grants
      await own.query('begin');
      await own.query('set local role service_role');
      const refused = await own.query(`delete from public.project_commands where false`).then(() => 'allowed', (e) => e.code);
      await own.query('rollback');
      expect(refused).toBe('42501');
      await own.query('begin');
      const asOwner = await own.query(`delete from public.project_commands where false`).then(() => 'allowed', (e) => e.code);
      await own.query('rollback');
      expect(asOwner).toBe('allowed');
    } finally {
      await own.end();
    }
  }));

  it('RISK (high, for whoever moves to the transaction pooler): a role or a sign-in claim set at session level on port 6543 is seen by ANOTHER client; only `set local` inside a transaction stays put', scrubbed(async () => {
    const a = client('6543');
    const b = client('6543');
    await a.connect();
    await b.connect();
    try {
      expect((await b.query('select current_user u')).rows[0].u).toBe('postgres');
      await a.query('set role service_role');
      await a.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: A.id, role: 'authenticated' })]);
      const seenByB: string[] = [];
      let claimSeenByB = false;
      for (let i = 0; i < 5; i++) {
        const r = (await b.query(`select current_user u, current_setting('request.jwt.claims', true) c`)).rows[0];
        seenByB.push(r.u);
        if (String(r.c).includes(A.id)) claimSeenByB = true;
      }
      console.log(`[verify6-remote] transaction pooler: client B (which set nothing) ran as ${[...new Set(seenByB)].join('/')}; A's sign-in claim visible to B: ${claimSeenByB}`);
      // the measured behaviour: B ran as A's role and saw A's claim (one server connection, shared)
      expect(seenByB.includes('service_role')).toBe(true);
      expect(claimSeenByB).toBe(true);
      // set local is scoped to its transaction
      await a.query('reset role');
      await a.query(`select set_config('request.jwt.claims', '', false)`);
      await b.query('begin');
      await b.query('set local role service_role');
      await b.query('commit');
      expect((await b.query('select current_user u')).rows[0].u).toBe('postgres');
    } finally {
      await a.query('reset role').catch(() => {});
      await a.query(`select set_config('request.jwt.claims', '', false)`).catch(() => {});
      await a.end().catch(() => {});
      await b.end().catch(() => {});
    }
    // nothing left behind on the pooler's connections
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = client('6543');
      await c.connect();
      const r = (await c.query(`select current_user u, coalesce(current_setting('request.jwt.claims', true), '') c`)).rows[0];
      seen.push(`${r.u}${r.c ? '+claims' : ''}`);
      await c.end();
    }
    expect(seen.every((s) => s === 'postgres')).toBe(true);
  }));

  it('a creator and a visitor reach no Supabase-internal table through SQL roles: storage, auth, vault, the bookkeeping table', scrubbed(async () => {
    const own = client();
    await own.connect();
    try {
      for (const role of ['anon', 'authenticated'] as const) {
        for (const sql of [
          'select count(*) from supabase_migrations.schema_migrations',
          'select count(*) from auth.users',
          'select count(*) from vault.decrypted_secrets',
        ]) {
          await own.query('begin');
          await own.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: A.id, role })]);
          await own.query(`set local role ${role}`);
          const r = await own.query(sql).then(() => 'allowed', (e) => e.code);
          await own.query('rollback');
          expect(r, `${role}: ${sql}`).toBe('42501');
        }
        // storage's tables: row-level security with no policy, so nothing is seen
        await own.query('begin');
        await own.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: A.id, role })]);
        await own.query(`set local role ${role}`);
        const objs = await own.query(`select count(*)::int n from storage.objects`).then((r) => r.rows[0].n, (e) => e.code);
        const bks = await own.query(`select count(*)::int n from storage.buckets`).then((r) => r.rows[0].n, (e) => e.code);
        await own.query('rollback');
        expect([0, '42501']).toContain(objs);
        expect([0, '42501']).toContain(bks);
      }
    } finally {
      await own.end();
    }
  }));

  // -------------------------------------------------------------------------------------------------------------
  // Storage
  // -------------------------------------------------------------------------------------------------------------
  it('the product bucket: a visitor and a creator cannot read, list, sign or write it; it stays private and empty', scrubbed(async () => {
    const key = `projects/${randomUUID()}/video/${randomUUID()}.mp4`;
    for (const who of ['anon', { token: A.token }] as Who[]) {
      expect((await call(who, 'GET', `/storage/v1/bucket/${PRODUCT_BUCKET}`)).status).toBeGreaterThanOrEqual(400);
      const l = await call(who, 'POST', `/storage/v1/object/list-v2/${PRODUCT_BUCKET}`, { prefix: '', limit: 10 });
      expect(l.status >= 400 || ((l.json?.objects?.length ?? 0) + (l.json?.folders?.length ?? 0)) === 0).toBe(true);
      const up = await call(who, 'POST', `/storage/v1/object/${PRODUCT_BUCKET}/${key}`, Buffer.from('x'), { 'content-type': 'video/mp4' });
      if (up.status < 300) await storeFor(PRODUCT_BUCKET).delete(key); // never expected; removed if it happened
      expect(up.status).toBeGreaterThanOrEqual(400);
      expect((await call(who, 'POST', `/storage/v1/object/upload/sign/${PRODUCT_BUCKET}/${key}`)).status).toBeGreaterThanOrEqual(400);
      expect((await call(who, 'PUT', `/storage/v1/bucket/${PRODUCT_BUCKET}`, { public: true })).status).toBeGreaterThanOrEqual(400);
    }
    const b = await call('service', 'GET', `/storage/v1/bucket/${PRODUCT_BUCKET}`);
    expect(b.json.public).toBe(false);
    const all = await call('service', 'POST', `/storage/v1/object/list-v2/${PRODUCT_BUCKET}`, { prefix: '', limit: 10 });
    expect(all.json.objects).toEqual([]);
  }));

  it('a signed link opens only its own object: not another project\'s, not by `..` or encoded tricks, not in another bucket, not with a forged, altered or missing token', scrubbed(async () => {
    const link = await storeA.signLink(k1, 120);
    const u = new URL(link.url);
    const token = u.searchParams.get('token') as string;
    const base = `/storage/v1/object/sign/${bucketA}`;
    // the link itself works
    const ok = await rawGet(`${u.pathname}?token=${token}`);
    expect(ok.status).toBe(200);
    expect(ok.body.equals(bytes1)).toBe(true);
    const leaks: string[] = [];
    const tryPath = async (label: string, p: string) => {
      const r = await rawGet(p);
      if (r.status === 200 && (r.body.equals(bytes2) || r.body.toString().includes('bucket b'))) leaks.push(`${label}: served another object`);
      return r;
    };
    // another project's object with this token
    expect((await tryPath('other key', `${base}/${k2}?token=${token}`)).status).toBeGreaterThanOrEqual(400);
    // climbing out of its own path to another's
    for (const [label, p] of [
      ['..', `${base}/${k1}/../../../${P2}/video/${k2.split('/').pop()}?token=${token}`],
      ['%2e%2e', `${base}/${k1}/%2e%2e/%2e%2e/%2e%2e/${P2}/video/${k2.split('/').pop()}?token=${token}`],
      ['%2F', `${base}/${k2.replace(/\//g, '%2F')}?token=${token}`],
      ['double slash', `${base}//${k2}?token=${token}`],
      ['other key, own key in a second token', `${base}/${k2}?token=garbage&token=${token}`],
      ['own path, then other via ..', `${base}/projects/${P1}/../${P2}/video/${k2.split('/').pop()}?token=${token}`],
    ] as [string, string][]) {
      const r = await tryPath(label, p);
      expect(r.status === 200 ? r.body.equals(bytes1) : true, `${label}: ${r.status}`).toBe(true);
    }
    // the same key in another bucket
    expect((await tryPath('other bucket', `/storage/v1/object/sign/${bucketB}/${k1}?token=${token}`)).status).toBeGreaterThanOrEqual(400);
    // forged and altered tokens, and none, on the object whose link was already fetched (warm in the CDN)
    const t = jwtParts(token);
    const altered = `${token.split('.')[0]}.${b64u({ ...t.payload, url: `${bucketA}/${k2}` })}.${t.sig}`;
    const longer = `${token.split('.')[0]}.${b64u({ ...t.payload, exp: t.payload.exp + 86_400 })}.${t.sig}`;
    for (const [label, p] of [
      ['no token', `${u.pathname}`],
      ['empty token', `${u.pathname}?token=`],
      ['garbage token', `${u.pathname}?token=${randomBytes(24).toString('base64url')}`],
      ['alg none', `${u.pathname}?token=${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(t.payload)}.`],
      ['url altered to another key', `${base}/${k2}?token=${altered}`],
      ['lifetime lengthened', `${u.pathname}?token=${longer}`],
    ] as [string, string][]) {
      const r = await tryPath(label, p);
      expect(r.status, `${label}`).toBeGreaterThanOrEqual(400);
    }
    expect(leaks).toEqual([]);
    console.log(`[verify6-remote] signed link: token claims ${Object.keys(t.payload).join(',')}, alg ${t.header.alg}; 6 path tricks, another bucket and 6 bad tokens gave nothing else`);
  }), 60_000);

  it('an expired link is refused even when the CDN holds its object (fetched while valid)', scrubbed(async () => {
    const link = await storeA.signLink(k1, 3);
    const signedAt = Date.now();
    const first = await fetch(link.url);
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const again = await fetch(link.url);
    const cache = again.headers.get('cf-cache-status');
    await again.arrayBuffer();
    await new Promise((ok) => setTimeout(ok, Math.max(0, signedAt + 5000 - Date.now())));
    const late = await fetch(link.url);
    await late.arrayBuffer();
    console.log(`[verify6-remote] expired link: second fetch cache ${cache}; after expiry ${late.status} (cache ${late.headers.get('cf-cache-status')})`);
    expect(late.ok).toBe(false);
  }), 30_000);

  it('RISK (low): a link fetched before its object is overwritten keeps serving the OLD bytes for a while (the CDN copy)', scrubbed(async () => {
    const k = `projects/${P1}/references/${randomUUID()}.png`;
    await storeA.put(k, { bytes: Buffer.from('old picture') });
    const link = await storeA.signLink(k, 300);
    const r1 = await fetch(link.url);
    await r1.arrayBuffer();
    await storeA.put(k, { bytes: Buffer.from('new picture') });
    const at = Date.now();
    let staleFor = 0;
    while (Date.now() - at < 90_000) {
      const r = await fetch(link.url);
      const body = Buffer.from(await r.arrayBuffer()).toString();
      if (body !== 'old picture') break;
      staleFor = Math.round((Date.now() - at) / 1000);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
    console.log(`[verify6-remote] after an overwrite, the used link served the old bytes for about ${staleFor} s`);
    expect(staleFor).toBeLessThan(90);
  }), 120_000);

  it('deleting one object removes exactly that name: not a sibling whose name starts with it, not the children of a folder name', scrubbed(async () => {
    await storeA.delete(`projects/${P1}`);
    expect(await storeA.has(k1)).toBe(true);
    await storeA.deleteMany([k1]);
    expect(await storeA.has(k1)).toBe(false);
    expect(await storeA.has(k1x)).toBe(true);
    expect(await storeA.has(k2)).toBe(true);
    // a list prefix with a LIKE wildcard in it matches only what starts with it literally (the store filters too)
    const wild = await storeA.listAll(`projects/${P1.slice(0, 7)}_`);
    expect(wild.every((k) => k.startsWith(`projects/${P1.slice(0, 7)}_`))).toBe(true);
  }));
});

function storeFor(bucket: string): SupabaseProjectStore {
  return new SupabaseProjectStore({ url: cfg().url, secretKey: cfg().secret, bucket });
}

/** Joins a Realtime channel asking for changes to a public table, as the token's user; returns what came back in 6 s. */
async function realtimeJoin(token: string, table: string): Promise<{ event: string; payload: any }[]> {
  const c = cfg();
  const ws = new WebSocket(`${c.url.replace(/^https/, 'wss')}/realtime/v1/websocket?apikey=${encodeURIComponent(c.publishable)}&vsn=1.0.0`);
  const out: { event: string; payload: any }[] = [];
  await new Promise<void>((ok) => {
    const t = setTimeout(ok, 6000);
    ws.onopen = () => ws.send(JSON.stringify({ topic: `realtime:v6-${randomUUID().slice(0, 8)}`, event: 'phx_join', payload: { access_token: token, config: { postgres_changes: [{ event: '*', schema: 'public', table }] } }, ref: '1' }));
    ws.onmessage = (m) => { try { out.push(JSON.parse(String(m.data))); } catch { /* not JSON */ } };
    ws.onclose = () => { clearTimeout(t); ok(); };
    ws.onerror = () => { clearTimeout(t); ok(); };
  });
  try { ws.close(); } catch { /* closed */ }
  return out;
}
