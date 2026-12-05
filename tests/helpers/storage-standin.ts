// A local stand-in for the parts of Supabase's Storage REST API that lib/projects' SupabaseProjectStore uses, shaped as
// measured on the real project on 2026-12-05 (docs/handover/supabase-storage.md, step 3): errors are HTTP 400 with the
// real status in the body ({"statusCode":"404","error":"not_found","message":"Object not found","code":"NoSuchKey"});
// an upload onto an existing key without `x-upsert` and a move onto an existing key answer 409 KeyAlreadyExists; a range
// gives 206 clipped at the end and 416 past it; list-v2 without a delimiter is flat with `hasNext` / `nextCursor`; a
// delete of a list ignores missing names; a signed link is `/object/sign/<bucket>/<key>?token=...`, relative to
// `/storage/v1`, and fails after its time with 400 InvalidJWT.
//
// It is NOT Supabase: no row-level security, one secret key, objects kept as files in a temporary folder (so a 60 MB
// object is streamed in and out, not held in memory). It can be told to fail: the next N requests answer 503, 500 in
// the body, or have their connection cut, so the store's retries can be tested without the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { AddressInfo } from 'node:net';

export type Fault = 'http503' | 'body500' | 'reset' | 'reset-mid-body' | 'slowdown';

export interface StandInRequest { method: string; path: string; status: number; range?: string; upsert?: boolean; bodyKind?: string }

export interface StorageStandIn {
  /** The project URL to give the store (the store adds /storage/v1). */
  url: string;
  secret: string;
  /** Every request seen, in order. */
  requests: StandInRequest[];
  /** The next `n` requests (that match `filter`, if given) fail this way. */
  failNext(n: number, fault: Fault, filter?: (method: string, path: string) => boolean): void;
  /** Objects of a bucket, name to bytes length. */
  objects(bucket: string): Map<string, number>;
  /** The most objects one list-v2 page returns (to exercise paging); 1000 by default, as the real server. */
  pageSize: number;
  close(): Promise<void>;
}

interface Bucket { id: string; public: boolean; file_size_limit: number | null; objects: Map<string, string> }

export async function startStorageStandIn(o: { pageSize?: number } = {}): Promise<StorageStandIn> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-storage-standin-'));
  const secret = `sb_secret_standin_${randomBytes(12).toString('hex')}`;
  const buckets = new Map<string, Bucket>();
  const tokens = new Map<string, { bucket: string; key: string; exp: number }>();
  const requests: StandInRequest[] = [];
  const faults: { fault: Fault; filter?: (m: string, p: string) => boolean }[] = [];
  const state = { pageSize: o.pageSize ?? 1000 };

  const err = (res: http.ServerResponse, status: number, code: string, message: string, error = code) => {
    const body = JSON.stringify({ statusCode: String(status), error, message, code });
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return 400;
  };
  const json = (res: http.ServerResponse, value: unknown, status = 200) => {
    const body = JSON.stringify(value);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return status;
  };
  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const t = Buffer.concat(chunks).toString('utf8');
    return t ? JSON.parse(t) : {};
  };
  const authorised = (req: http.IncomingMessage) => req.headers.apikey === secret && (req.headers.authorization === undefined || req.headers.authorization === `Bearer ${secret}`);
  const fileOf = (b: Bucket, key: string) => b.objects.get(key);
  const sizeOf = (f: string) => fs.statSync(f).size;

  async function serveObject(req: http.IncomingMessage, res: http.ServerResponse, file: string, faultMidBody: boolean): Promise<number> {
    const total = sizeOf(file);
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) return err(res, 416, 'InvalidRange', 'invalid range');
      const start = Number(m[1]);
      const end = Math.min(m[2] === '' ? total - 1 : Number(m[2]), total - 1);
      if (start >= total) {
        res.writeHead(416, { 'content-range': `bytes */${total}`, 'content-length': 0 });
        res.end();
        return 416;
      }
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${total}` });
      await pipeline(fs.createReadStream(file, { start, end }), res);
      return 206;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total, 'accept-ranges': 'bytes' });
    if (faultMidBody) {
      // half the body, then the connection is cut
      const half = Math.max(1, Math.floor(total / 2));
      await new Promise<void>((ok) => fs.createReadStream(file, { start: 0, end: half - 1 }).on('end', ok).pipe(res, { end: false }));
      req.socket.destroy();
      return 200;
    }
    await pipeline(fs.createReadStream(file), res);
    return 200;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<StandInRequest> {
    const u = new URL(req.url ?? '/', 'http://standin');
    const method = req.method ?? 'GET';
    const p = decodeURIComponent(u.pathname);
    const rec: StandInRequest = { method, path: p, status: 0, range: req.headers.range, upsert: req.headers['x-upsert'] === 'true' };
    const i = faults.findIndex((f) => !f.filter || f.filter(method, p));
    if (i >= 0) {
      const { fault } = faults.splice(i, 1)[0];
      if (fault === 'reset') { req.socket.destroy(); rec.status = -1; return rec; }
      if (fault === 'http503') { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('busy'); rec.status = 503; return rec; }
      if (fault === 'body500') { rec.status = err(res, 500, 'InternalError', 'internal'); return rec; }
      if (fault === 'slowdown') { rec.status = err(res, 503, 'SlowDown', 'slow down'); return rec; }
      if (fault === 'reset-mid-body') {
        // handled below for a download; anything else is cut at once
        const m = /^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/.exec(p);
        const b = m && buckets.get(m[1]);
        const f = b && fileOf(b, m![2]);
        if (method === 'GET' && f) { rec.status = await serveObject(req, res, f, true); return rec; }
        req.socket.destroy(); rec.status = -1; return rec;
      }
    }
    // A signed link: no key needed.
    let m = /^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/.exec(p);
    if (m && method === 'GET') {
      const t = tokens.get(u.searchParams.get('token') ?? '');
      if (!t || t.bucket !== m[1] || t.key !== m[2]) { rec.status = err(res, 400, 'InvalidJWT', 'invalid signature'); return rec; }
      if (t.exp < Date.now()) { rec.status = err(res, 400, 'InvalidJWT', '"exp" claim timestamp check failed'); return rec; }
      const b = buckets.get(t.bucket);
      const f = b && fileOf(b, t.key);
      if (!f) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
      rec.status = await serveObject(req, res, f, false);
      return rec;
    }
    if (!authorised(req)) { rec.status = err(res, 403, 'AccessDenied', 'new row violates row-level security policy', 'Unauthorized'); return rec; }

    // Buckets
    if (p === '/storage/v1/bucket' && method === 'GET') { rec.status = json(res, [...buckets.values()].map((b) => ({ id: b.id, name: b.id, public: b.public, file_size_limit: b.file_size_limit }))); return rec; }
    if (p === '/storage/v1/bucket' && method === 'POST') {
      const body = await readJson(req);
      const id = String(body.id ?? body.name);
      if (buckets.has(id)) { rec.status = err(res, 409, 'BucketAlreadyExists', 'The resource already exists', 'Duplicate'); return rec; }
      buckets.set(id, { id, public: body.public === true, file_size_limit: typeof body.file_size_limit === 'number' ? body.file_size_limit : null, objects: new Map() });
      rec.status = json(res, { name: id });
      return rec;
    }
    m = /^\/storage\/v1\/bucket\/([^/]+)(\/empty)?$/.exec(p);
    if (m) {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found', 'Bucket not found'); return rec; }
      if (m[2] && method === 'POST') { for (const f of b.objects.values()) fs.rmSync(f, { force: true }); b.objects.clear(); rec.status = json(res, { message: 'Successfully emptied' }); return rec; }
      if (method === 'GET') { rec.status = json(res, { id: b.id, name: b.id, public: b.public, file_size_limit: b.file_size_limit, allowed_mime_types: null }); return rec; }
      if (method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.public === 'boolean') b.public = body.public;
        if ('file_size_limit' in body) b.file_size_limit = typeof body.file_size_limit === 'number' ? body.file_size_limit : null;
        rec.status = json(res, { message: 'Successfully updated' });
        return rec;
      }
      if (method === 'DELETE') {
        if (b.objects.size) { rec.status = err(res, 409, 'ResourceNotEmpty', 'The bucket you tried to delete is not empty'); return rec; }
        buckets.delete(b.id);
        rec.status = json(res, { message: 'Successfully deleted' });
        return rec;
      }
    }

    // Objects
    if (p === '/storage/v1/object/move' || p === '/storage/v1/object/copy') {
      const body = await readJson(req);
      const b = buckets.get(String(body.bucketId));
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      const from = String(body.sourceKey);
      const to = String(body.destinationKey);
      const f = fileOf(b, from);
      if (!f) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
      const upsert = req.headers['x-upsert'] === 'true';
      if (b.objects.has(to) && from !== to && (p.endsWith('/move') || !upsert)) { rec.status = err(res, 409, 'KeyAlreadyExists', 'The resource already exists', 'Duplicate'); return rec; }
      if (p.endsWith('/move')) {
        b.objects.delete(from);
        b.objects.set(to, f);
        rec.status = json(res, { message: 'Successfully moved' });
      } else {
        const copy = path.join(dir, randomUUID());
        fs.copyFileSync(f, copy);
        const old = b.objects.get(to);
        b.objects.set(to, copy);
        if (old) fs.rmSync(old, { force: true });
        rec.status = json(res, { Key: `${b.id}/${to}` });
      }
      return rec;
    }
    m = /^\/storage\/v1\/object\/list-v2\/([^/]+)$/.exec(p);
    if (m && method === 'POST') {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      const body = await readJson(req);
      const prefix = String(body.prefix ?? '');
      const limit = Math.min(Number(body.limit ?? 1000), state.pageSize);
      const cursor = typeof body.cursor === 'string' ? Buffer.from(body.cursor, 'base64url').toString('utf8') : null;
      const names = [...b.objects.keys()].filter((k) => k.startsWith(prefix) && (cursor === null || k > cursor)).sort();
      const page = names.slice(0, limit);
      const hasNext = names.length > limit;
      const out: Record<string, unknown> = {
        folders: [],
        objects: page.map((name) => ({ name, id: randomUUID(), metadata: { size: sizeOf(b.objects.get(name)!) } })),
        hasNext,
      };
      if (hasNext) out.nextCursor = Buffer.from(page[page.length - 1], 'utf8').toString('base64url');
      rec.status = json(res, out);
      return rec;
    }
    m = /^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/.exec(p);
    if (m && method === 'POST') {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      if (!fileOf(b, m[2])) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
      const body = await readJson(req);
      const expiresIn = Number(body.expiresIn);
      if (!Number.isSafeInteger(expiresIn) || expiresIn < 1) { rec.status = err(res, 400, 'InvalidRequest', 'expiresIn'); return rec; }
      const token = randomBytes(16).toString('hex');
      tokens.set(token, { bucket: b.id, key: m[2], exp: Date.now() + expiresIn * 1000 });
      rec.status = json(res, { signedURL: `/object/sign/${b.id}/${m[2].split('/').map(encodeURIComponent).join('/')}?token=${token}` });
      return rec;
    }
    m = /^\/storage\/v1\/object\/info\/(?:authenticated\/)?([^/]+)\/(.+)$/.exec(p);
    if (m && method === 'GET') {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      const f = fileOf(b, m[2]);
      if (!f) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
      rec.status = json(res, { name: m[2], bucket_id: b.id, size: sizeOf(f) });
      return rec;
    }
    m = /^\/storage\/v1\/object\/([^/]+)$/.exec(p);
    if (m && method === 'DELETE') {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      const body = await readJson(req);
      const gone: { name: string }[] = [];
      for (const k of (body.prefixes as string[]) ?? []) {
        const f = b.objects.get(k);
        if (f) { fs.rmSync(f, { force: true }); b.objects.delete(k); gone.push({ name: k }); }
      }
      rec.status = json(res, gone);
      return rec;
    }
    m = /^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/.exec(p);
    if (m) {
      const b = buckets.get(m[1]);
      if (!b) { rec.status = err(res, 404, 'NoSuchBucket', 'Bucket not found'); return rec; }
      const key = m[2];
      if (method === 'GET') {
        const f = fileOf(b, key);
        if (!f) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
        rec.status = await serveObject(req, res, f, false);
        return rec;
      }
      if (method === 'POST' || method === 'PUT') {
        const upsert = req.headers['x-upsert'] === 'true';
        const declared = Number(req.headers['content-length'] ?? NaN);
        rec.bodyKind = req.headers['transfer-encoding'] ? 'chunked' : 'length';
        if (b.file_size_limit !== null && Number.isFinite(declared) && declared > b.file_size_limit) {
          req.resume();
          rec.status = err(res, 413, 'EntityTooLarge', 'The object exceeded the maximum allowed size', 'Payload too large');
          return rec;
        }
        // Written under a new name, recorded only when whole (as the real server: a new version, then the row).
        const tmp = path.join(dir, randomUUID());
        try {
          await pipeline(req, fs.createWriteStream(tmp));
        } catch {
          fs.rmSync(tmp, { force: true });
          rec.status = -1;
          return rec;
        }
        if (Number.isFinite(declared) && sizeOf(tmp) !== declared) { fs.rmSync(tmp, { force: true }); rec.status = err(res, 400, 'InvalidRequest', 'body shorter than declared'); return rec; }
        if (b.file_size_limit !== null && sizeOf(tmp) > b.file_size_limit) { fs.rmSync(tmp, { force: true }); rec.status = err(res, 413, 'EntityTooLarge', 'The object exceeded the maximum allowed size'); return rec; }
        if (b.objects.has(key) && !upsert) { fs.rmSync(tmp, { force: true }); rec.status = err(res, 409, 'KeyAlreadyExists', 'The resource already exists', 'Duplicate'); return rec; }
        const old = b.objects.get(key);
        b.objects.set(key, tmp);
        if (old) fs.rmSync(old, { force: true });
        rec.status = json(res, { Key: `${b.id}/${key}`, Id: randomUUID() });
        return rec;
      }
      if (method === 'DELETE') {
        const f = fileOf(b, key);
        if (!f) { rec.status = err(res, 404, 'NoSuchKey', 'Object not found', 'not_found'); return rec; }
        fs.rmSync(f, { force: true });
        b.objects.delete(key);
        rec.status = json(res, { message: 'Successfully deleted' });
        return rec;
      }
    }
    rec.status = err(res, 404, 'not_found', `no route ${method} ${p}`);
    return rec;
  }

  const server = http.createServer((req, res) => {
    handle(req, res)
      .then((rec) => requests.push(rec))
      .catch(() => {
        try { res.destroy(); } catch { /* gone */ }
      });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    secret,
    requests,
    failNext(n, fault, filter) {
      for (let i = 0; i < n; i++) faults.push({ fault, filter });
    },
    objects(bucket) {
      const b = buckets.get(bucket);
      return new Map([...(b?.objects ?? new Map<string, string>())].map(([k, f]) => [k, sizeOf(f)]));
    },
    get pageSize() { return state.pageSize; },
    set pageSize(v: number) { state.pageSize = v; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
