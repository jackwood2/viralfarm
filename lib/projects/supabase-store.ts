// REQ-TECH-90: the project store on Supabase Storage, the second implementation of ProjectStore (store.ts), with the same
// behaviour as the local folder. One PRIVATE bucket; only the back end, holding the secret key, reads or writes it (no
// storage policy grants a creator or a visitor anything); a creator gets a file only through a link signed here after
// read.ts has checked the project is theirs.
//
// It calls Storage's REST API with fetch (no client library). What it relies on, as read in Supabase's documentation and
// the Storage server's source and measured on the real project (docs/handover/supabase-storage.md):
// - An upload with `x-upsert: true` replaces the object; the server writes the new bytes as a new version and then points
//   the object's row at it in one transaction, so a reader sees the old object or the new one, whole. An upload that does
//   not finish leaves nothing.
// - A move onto an existing key is REFUSED (409 KeyAlreadyExists), unlike the local folder's rename: `move` then copies
//   with `x-upsert` (the same replace as an upload) and removes the source.
// - A refusal comes back as HTTP 400 with the real status in the body (`{"statusCode":"404","code":"NoSuchKey"}`); a HEAD
//   of a missing object is a bare 400, so `size` and `has` read `GET /object/info/...`.
// - A Range read answers 206, clipped at the object's end, and 416 past it (read as no bytes, as the local folder gives).
// - list-v2 without a delimiter lists every key under a prefix, at any depth, at most 1000 a page, with a cursor.
// - A delete of a list ignores names that are not there; at most 1000 names a call.
// - A signed link (`POST /object/sign/...`, `expiresIn` in seconds) works for that long and then answers 400 InvalidJWT.
//   It cannot be revoked; deleting or moving the object ends it.
// - No rate limit for Storage is published; 429 (the pooler full), 503 SlowDown and 5xx are retried, a few times, with
//   growing waits. A refusal (4xx) is never retried.
//
// Nothing secret leaves this file: an error names the operation, the key, the HTTP status and Storage's own code and
// message (the secret and the project's host scrubbed from it), never the URL, the key or a header. It logs nothing.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { ProjectsError } from './errors';
import { LocalDirProjectStore, MissingObjectError, assertKey, isMissingObject, type MediaLink, type MediaLinkSigner, type ProjectStore } from './store';
import { readProjectSetting, type Env } from './config';

export interface SupabaseProjectStoreOptions {
  /** The project's URL (SUPABASE_URL); Storage is at `<url>/storage/v1`. */
  url: string;
  /** The secret key (SUPABASE_SERVICE_ROLE_KEY). Never sent anywhere but this project's API. */
  secretKey: string;
  /** The one private bucket (PROJECT_STORE_BUCKET). */
  bucket: string;
  /** Further attempts after a transient failure (default 3, so 4 attempts in all). */
  retries?: number;
  /** The first wait before a retry, doubled each time, with jitter, at most 8 s (default 250 ms). */
  retryBaseMs?: number;
  /** One request's time limit, for everything but moving a whole object (default 60 s). */
  timeoutMs?: number;
  /** One upload's or whole download's time limit (default 15 minutes). */
  transferTimeoutMs?: number;
  /** Keys asked for per list page (default 1000, the server's most). */
  listPageSize?: number;
  /** For tests: how a wait before a retry is made. */
  sleep?: (ms: number) => Promise<void>;
}

/** A Storage request that failed (other than a missing object, which is MissingObjectError). */
export class StorageRequestError extends Error {
  constructor(
    message: string,
    /** The HTTP status Storage meant (from the body when it answered 400 with another inside); 0 for no answer. */
    readonly status: number,
    /** Storage's own error code (e.g. EntityTooLarge, KeyAlreadyExists), when it gave one. */
    readonly storageCode: string | null,
    /** True when it was transient (the attempts ran out). */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'StorageRequestError';
  }
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{2,62}$/;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 544]);
const RETRY_CODES = new Set(['SlowDown', 'InternalError', 'DatabaseTimeout', 'ResourceLocked', 'LockTimeout', 'database_timeout', 'internal_server_error']);
const MISSING_CODES = new Set(['NoSuchKey', 'not_found']);
const CONTENT_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'application/json' };

class Transient extends Error {
  constructor(readonly status: number, readonly storageCode: string | null, readonly detail: string) {
    super(detail);
  }
}

interface Req {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  json?: unknown;
  bytes?: Buffer;
  /** A file sent as the body, read from disk as it goes (through node:http, see sendFile). */
  file?: string;
  timeoutMs?: number;
}

export class SupabaseProjectStore implements ProjectStore, MediaLinkSigner {
  readonly bucket: string;
  private readonly base: string;
  private readonly secret: string;
  private readonly host: string;
  private readonly retries: number;
  private readonly retryBaseMs: number;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly pageSize: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(o: SupabaseProjectStoreOptions) {
    const { base, host } = checkOptions(o);
    this.base = base;
    this.host = host;
    this.secret = o.secretKey;
    this.bucket = o.bucket;
    this.retries = o.retries ?? 3;
    this.retryBaseMs = o.retryBaseMs ?? 250;
    this.timeoutMs = o.timeoutMs ?? 60_000;
    this.transferTimeoutMs = o.transferTimeoutMs ?? 15 * 60_000;
    this.pageSize = Math.min(1000, Math.max(1, o.listPageSize ?? 1000));
    this.sleep = o.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
    if (!Number.isSafeInteger(this.retries) || this.retries < 0 || this.retries > 10) throw new ProjectsError('retries must be a whole number from 0 to 10', 'config');
  }

  // -------------------------------------------------------------------------------------------------------------
  // ProjectStore
  // -------------------------------------------------------------------------------------------------------------

  async put(key: string, source: { path: string } | { bytes: Buffer }): Promise<void> {
    assertKey(key);
    const type = CONTENT_TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream';
    // A file is read from disk as it is sent, never held whole; opened again on each attempt.
    if ('path' in source) fs.statSync(source.path); // a missing source file is the caller's error, not a retry
    const headers = { 'content-type': type, 'x-upsert': 'true', 'cache-control': 'no-cache' };
    const body = 'bytes' in source ? { bytes: source.bytes } : { file: source.path };
    const want = 'bytes' in source ? source.bytes.length : fs.statSync(source.path).size;
    // Chaos finding 6 (store-lie_upload): a store that answers "stored" and has not stored it would have the file
    // recorded as saved and missing. The object's size is read back; a mismatch (or no object) is written again, up to
    // `retries` more times, then the put fails loudly: nothing is recorded as saved.
    let got: number | null = null;
    for (let attempt = 0; ; attempt++) {
      const res = await this.request(`put ${key}`, { method: 'POST', path: this.objectPath('', key), headers, ...body, timeoutMs: this.transferTimeoutMs }, key);
      await drain(res);
      try { got = await this.size(key); } catch (e) { if (!isMissingObject(e)) throw e; got = null; }
      if (got === want) return;
      if (attempt >= this.retries) break;
      await this.sleep(this.retryBaseMs * 2 ** attempt);
    }
    throw new StorageRequestError(`put ${key}: Storage answered "stored" but does not hold it (read back ${got === null ? 'no object' : `${got} bytes`}, wrote ${want})`, 0, null, false);
  }

  async get(key: string): Promise<Buffer> {
    assertKey(key);
    return this.retrying(`get ${key}`, async () => {
      const res = await this.attempt(`get ${key}`, { method: 'GET', path: this.objectPath('authenticated/', key), timeoutMs: this.transferTimeoutMs }, key);
      const bytes = await readBody(res, `get ${key}`);
      checkLength(res, bytes.length, `get ${key}`);
      return bytes;
    });
  }

  async getRange(key: string, start: number, end: number): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error(`not a byte range: ${start}-${end}`);
    assertKey(key);
    return this.retrying(`get ${key} bytes ${start}-${end}`, async () => {
      const res = await this.attempt(`get ${key}`, { method: 'GET', path: this.objectPath('authenticated/', key), headers: { range: `bytes=${start}-${end}` } }, key, [416]);
      if (res.status === 416) {
        await drain(res);
        return Buffer.alloc(0); // starts past the end: no bytes, as the local folder reads it
      }
      if (res.status === 206) {
        const bytes = await readBody(res, `get ${key}`);
        checkLength(res, bytes.length, `get ${key}`);
        return bytes;
      }
      // 200: the whole object came back; keep only the range, reading no further than its end
      return readPrefix(res, start, end + 1, `get ${key}`);
    });
  }

  async size(key: string): Promise<number> {
    assertKey(key);
    const info = await this.json<{ size?: unknown }>(`size ${key}`, { method: 'GET', path: this.objectPath('info/', key) }, key);
    const n = Number(info.size);
    if (!Number.isSafeInteger(n) || n < 0) throw new StorageRequestError(`size ${key}: Storage gave no size`, 200, null, false);
    return n;
  }

  async getToFile(key: string, dest: string): Promise<void> {
    assertKey(key);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await this.retrying(`get ${key} to a file`, async () => {
      const res = await this.attempt(`get ${key}`, { method: 'GET', path: this.objectPath('authenticated/', key), timeoutMs: this.transferTimeoutMs }, key);
      const tmp = `${dest}.partial-${randomUUID()}`;
      let n = 0;
      try {
        if (!res.body) throw new Transient(res.status, null, 'no body');
        const count = new Transform({ transform(chunk: Buffer, _e, done) { n += chunk.length; done(null, chunk); } });
        await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), count, fs.createWriteStream(tmp));
        checkLength(res, n, `get ${key}`);
        fs.renameSync(tmp, dest);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        if (e instanceof Transient || e instanceof StorageRequestError) throw e;
        throw new Transient(0, null, `the download was cut (${errCode(e)})`);
      }
    });
  }

  async has(key: string): Promise<boolean> {
    try {
      await this.size(key);
      return true;
    } catch (e) {
      if (e instanceof MissingObjectError) return false;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    await this.deleteMany([key]);
  }

  /** Removes the objects; names that are not there are not an error. At most 1000 a request, as the server allows. */
  async deleteMany(names: string[]): Promise<void> {
    for (const k of names) assertKey(k);
    for (let i = 0; i < names.length; i += 1000) {
      const chunk = names.slice(i, i + 1000);
      await drain(await this.request(`delete ${chunk.length === 1 ? chunk[0] : `${chunk.length} objects`}`, { method: 'DELETE', path: `/object/${this.bucket}`, json: { prefixes: chunk } }, null));
    }
  }

  async move(from: string, to: string): Promise<void> {
    assertKey(from);
    assertKey(to);
    if (from === to) {
      await this.size(from); // as the local rename: nothing to do, but the object must be there
      return;
    }
    let attempts = 0;
    try {
      await this.retrying(`move ${from} to ${to}`, async () => {
        attempts++;
        await drain(await this.attempt(`move ${from} to ${to}`, { method: 'POST', path: '/object/move', json: { bucketId: this.bucket, sourceKey: from, destinationKey: to } }, from));
      });
    } catch (e) {
      if (e instanceof StorageRequestError && e.storageCode === 'KeyAlreadyExists') {
        // The destination exists: replace it as an upload would (copy with x-upsert), then remove the source.
        await drain(await this.request(`move ${from} over ${to}`, { method: 'POST', path: '/object/copy', headers: { 'x-upsert': 'true' }, json: { bucketId: this.bucket, sourceKey: from, destinationKey: to } }, from));
        await this.delete(from);
        return;
      }
      // An earlier attempt may have moved it, its answer lost: the source gone and the destination there is a move done.
      if (e instanceof MissingObjectError && attempts > 1 && (await this.has(to))) return;
      throw e;
    }
  }

  async list(prefix: string): Promise<string[]> {
    assertKey(prefix);
    const under = `${prefix}/`;
    return (await this.listAll(under)).filter((k) => k.startsWith(under) && k.length > under.length).sort();
  }

  /** Every object name starting with `prefix` (any string, '' for the whole bucket), for maintenance and tests. */
  async listAll(prefix: string): Promise<string[]> {
    if (typeof prefix !== 'string' || /\.\.|^\/|\/\//.test(prefix)) throw new Error(`not a storage key: ${JSON.stringify(prefix)}`);
    const out: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 1_000_000; page++) {
      const r = await this.json<{ objects?: { name?: unknown }[]; hasNext?: unknown; nextCursor?: unknown }>(`list ${prefix || 'the bucket'}`, {
        method: 'POST', path: `/object/list-v2/${this.bucket}`, json: { prefix, limit: this.pageSize, ...(cursor ? { cursor } : {}) },
      }, null);
      for (const o of r.objects ?? []) if (typeof o.name === 'string') out.push(o.name);
      if (r.hasNext !== true) break;
      if (typeof r.nextCursor !== 'string' || r.nextCursor === cursor) throw new StorageRequestError(`list ${prefix}: Storage said there was more but gave no new cursor`, 200, null, false);
      cursor = r.nextCursor;
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------------------------
  // MediaLinkSigner
  // -------------------------------------------------------------------------------------------------------------

  async signLink(key: string, seconds: number): Promise<MediaLink> {
    assertKey(key);
    if (!Number.isSafeInteger(seconds) || seconds < 1) throw new ProjectsError(`a link's lifetime must be a whole number of seconds, at least 1, got ${seconds}`, 'invalid');
    const at = Date.now();
    const r = await this.json<{ signedURL?: unknown }>(`sign ${key}`, { method: 'POST', path: this.objectPath('sign/', key), json: { expiresIn: seconds } }, key);
    if (typeof r.signedURL !== 'string' || !r.signedURL.startsWith('/object/sign/')) throw new StorageRequestError(`sign ${key}: Storage gave no link`, 200, null, false);
    return { url: `${this.base}${r.signedURL}`, expiresAt: new Date(at + seconds * 1000).toISOString() };
  }

  // -------------------------------------------------------------------------------------------------------------
  // The bucket (tools/storage/setup-supabase.ts)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Makes the bucket exist, private, with this per-file size limit; changes only what differs. Never makes one public and
   * never removes anything. Returns what it found and did (nothing secret).
   */
  static async ensurePrivateBucket(
    o: Pick<SupabaseProjectStoreOptions, 'url' | 'secretKey' | 'bucket' | 'retryBaseMs'>,
    want: { fileSizeLimit: number },
  ): Promise<{ bucket: string; created: boolean; changed: string[]; public: false; fileSizeLimit: number }> {
    if (!Number.isSafeInteger(want.fileSizeLimit) || want.fileSizeLimit < 1) throw new ProjectsError('the per-file size limit must be a whole number of bytes', 'config');
    const s = new SupabaseProjectStore({ ...o });
    const found = await s.json<{ public?: unknown; file_size_limit?: unknown } | null>(`read bucket ${o.bucket}`, { method: 'GET', path: `/bucket/${o.bucket}` }, null, true);
    if (!found) {
      await drain(await s.request(`create bucket ${o.bucket}`, { method: 'POST', path: '/bucket', json: { id: o.bucket, name: o.bucket, public: false, file_size_limit: want.fileSizeLimit } }, null));
      return { bucket: o.bucket, created: true, changed: [], public: false, fileSizeLimit: want.fileSizeLimit };
    }
    const changed: string[] = [];
    if (found.public !== false) changed.push('public');
    if (Number(found.file_size_limit) !== want.fileSizeLimit) changed.push('file_size_limit');
    if (changed.length) {
      await drain(await s.request(`update bucket ${o.bucket}`, { method: 'PUT', path: `/bucket/${o.bucket}`, json: { public: false, file_size_limit: want.fileSizeLimit } }, null));
    }
    return { bucket: o.bucket, created: false, changed, public: false, fileSizeLimit: want.fileSizeLimit };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------------------------------------------

  private objectPath(kind: '' | 'authenticated/' | 'info/' | 'sign/', key: string): string {
    return `/object/${kind}${this.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  /** A request, retried on transient failures; a 2xx response (or one of `also`). */
  private request(op: string, r: Req, key: string | null, also: number[] = []): Promise<Response> {
    return this.retrying(op, () => this.attempt(op, r, key, also));
  }

  private async json<T>(op: string, r: Req, key: string | null, missingIsNull = false): Promise<T> {
    return this.retrying(op, async () => {
      let res: Response;
      try {
        res = await this.attempt(op, r, key);
      } catch (e) {
        if (missingIsNull && e instanceof StorageRequestError && e.status === 404) return null as T;
        throw e;
      }
      const text = (await readBody(res, op)).toString('utf8');
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new StorageRequestError(`${op}: Storage's answer was not JSON`, res.status, null, false);
      }
    });
  }

  private async retrying<T>(op: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof Transient)) throw e;
        if (attempt >= this.retries) {
          throw new StorageRequestError(`${op}: failed after ${attempt + 1} attempts (${this.clean(e.detail)})`, e.status, e.storageCode, true);
        }
        const wait = Math.min(8000, this.retryBaseMs * 2 ** attempt);
        await this.sleep(Math.round(wait / 2 + Math.random() * (wait / 2)));
      }
    }
  }

  /** One try. Throws Transient (to be retried), MissingObjectError, or StorageRequestError. */
  private async attempt(op: string, r: Req, key: string | null, also: number[] = []): Promise<Response> {
    const headers: Record<string, string> = { apikey: this.secret, authorization: `Bearer ${this.secret}`, ...(r.headers ?? {}) };
    let body: Buffer | string | undefined;
    if (r.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(r.json);
    } else if (r.bytes) {
      body = r.bytes;
    }
    let res: Response;
    try {
      const signal = AbortSignal.timeout(r.timeoutMs ?? this.timeoutMs);
      res = r.file !== undefined
        ? await sendFile(`${this.base}${r.path}`, r.method, headers, r.file, signal)
        : await fetch(`${this.base}${r.path}`, { method: r.method, headers, body: body as BodyInit | undefined, signal });
    } catch (e) {
      throw new Transient(0, null, `no answer: ${errCode(e)}`);
    }
    if ((res.status >= 200 && res.status < 300) || also.includes(res.status)) return res;
    let text = '';
    try {
      text = (await readBody(res, op)).toString('utf8').slice(0, 2000);
    } catch {
      /* the refusal's body was cut: judged by its status alone */
    }
    let parsed: { statusCode?: unknown; code?: unknown; error?: unknown; message?: unknown } = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    const inner = Number(parsed.statusCode);
    const status = res.status === 400 && Number.isSafeInteger(inner) && inner > 0 ? inner : res.status;
    const code = typeof parsed.code === 'string' ? parsed.code : typeof parsed.error === 'string' ? parsed.error : null;
    const message = typeof parsed.message === 'string' ? parsed.message : '';
    if (key !== null && status === 404 && (code === null || MISSING_CODES.has(code))) throw new MissingObjectError(key);
    if (RETRY_STATUS.has(status) || status >= 520 || (code !== null && RETRY_CODES.has(code))) {
      throw new Transient(status, code, `${status}${code ? ` ${code}` : ''}`);
    }
    const why = status === 413 || code === 'EntityTooLarge' ? 'too large: above the bucket\'s per-file limit or the project\'s global file size limit' : this.clean(message).slice(0, 200);
    throw new StorageRequestError(`${op}: Storage refused (${status}${code ? ` ${code}` : ''}${why ? `: ${why}` : ''}) in bucket ${this.bucket}`, status, code, false);
  }

  /** Storage's words, with anything that could name the project or a key taken out. */
  private clean(s: string): string {
    let out = String(s);
    for (const w of [this.secret, this.host, this.base]) if (w) out = out.split(w).join('<project>');
    return out.replace(/https?:\/\/\S+/g, '<url>').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>');
  }
}

// -------------------------------------------------------------------------------------------------------------
// Settings
// -------------------------------------------------------------------------------------------------------------

/**
 * The project store the settings name: `PROJECT_STORE=local` (with PROJECT_STORE_DIR) or `PROJECT_STORE=supabase` (with
 * SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and PROJECT_STORE_BUCKET). `links` is the store when it can sign links (Supabase),
 * else null. No setting has a default; a missing one is named, its value never echoed.
 */
export function projectStoreFromEnv(env: Env = process.env): { store: ProjectStore; links: MediaLinkSigner | null } {
  // Unset with PROJECT_STORE_DIR set: the local folder (as before PROJECT_STORE existed; tests and this machine).
  const kind = env.PROJECT_STORE?.trim() || (env.PROJECT_STORE_DIR?.trim() ? 'local' : undefined);
  if (kind === 'local') {
    const dir = env.PROJECT_STORE_DIR?.trim();
    if (!dir) throw new ProjectsError('PROJECT_STORE=local needs PROJECT_STORE_DIR (the folder)', 'config');
    return { store: new LocalDirProjectStore(dir), links: null };
  }
  if (kind === 'supabase') {
    const need = (name: string) => {
      const v = env[name]?.trim();
      if (!v) throw new ProjectsError(`PROJECT_STORE=supabase needs ${name}`, 'config');
      return v;
    };
    const store = new SupabaseProjectStore({ url: need('SUPABASE_URL'), secretKey: need('SUPABASE_SERVICE_ROLE_KEY'), bucket: need('PROJECT_STORE_BUCKET') });
    return { store, links: store };
  }
  throw new ProjectsError(`PROJECT_STORE must be "local" or "supabase"${kind ? '' : ' (it is not set)'}`, 'config');
}

/** MEDIA_LINK_SECONDS (REQ-TECH-90): how long a signed link to a creator's video or reference works. No default. */
export function mediaLinkSeconds(env: Env = process.env): number {
  return readProjectSetting('MEDIA_LINK_SECONDS', env);
}

// -------------------------------------------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------------------------------------------

function checkOptions(o: SupabaseProjectStoreOptions): { base: string; host: string } {
  if (!o || typeof o.secretKey !== 'string' || !o.secretKey) throw new ProjectsError('the Supabase store needs the secret key (SUPABASE_SERVICE_ROLE_KEY)', 'config');
  if (typeof o.bucket !== 'string' || !BUCKET_NAME.test(o.bucket)) throw new ProjectsError('PROJECT_STORE_BUCKET must be 3 to 63 of a-z, 0-9, dot, dash or underscore, starting with a letter or digit', 'config');
  let u: URL;
  try {
    u = new URL(o.url);
  } catch {
    throw new ProjectsError('SUPABASE_URL is not a URL', 'config');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) {
    throw new ProjectsError('SUPABASE_URL must be https (plain http only to this machine)', 'config');
  }
  return { base: `${u.origin}${u.pathname.replace(/\/+$/, '')}/storage/v1`, host: u.host };
}

/** The error's code (ECONNRESET, ETIMEDOUT, TimeoutError...), never its message (which may name the host). */
function errCode(e: unknown): string {
  type E = { name?: string; code?: unknown; cause?: E; errors?: E[] };
  const x = e as E;
  const code = (y: E | undefined): string | undefined => (typeof y?.code === 'string' && /^[A-Z_0-9]+$/.test(y.code) ? y.code : undefined);
  return code(x?.cause) ?? code(x?.cause?.errors?.[0]) ?? code(x?.cause?.cause) ?? code(x) ?? x?.cause?.name ?? x?.name ?? 'unknown';
}

async function readBody(res: Response, op: string): Promise<Buffer> {
  try {
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw new Transient(0, null, `${op}: the answer was cut (${errCode(e)})`);
  }
}

async function drain(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* nothing to read */
  }
}

function checkLength(res: Response, got: number, op: string): void {
  const h = res.headers.get('content-length');
  if (h !== null && Number(h) !== got) throw new Transient(res.status, null, `${op}: ${got} of ${h} bytes arrived`);
}

/**
 * Sends a file as a request's body with node:http(s), streamed from disk with its length declared, and gives the answer as
 * a Response. Not fetch: measured on Node 22 (tests/project-store-supabase.spec.ts), fetch keeps every piece of a streamed
 * request body until the request ends (a 60 MB upload held 60 MB), whatever the body's kind; node:http holds about 1 MB.
 */
async function sendFile(url: string, method: string, headers: Record<string, string>, file: string, signal: AbortSignal): Promise<Response> {
  const size = (await fs.promises.stat(file)).size;
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise<Response>((resolve, reject) => {
    const req = mod.request(u, { method, headers: { ...headers, 'content-length': String(size) }, signal }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') h.set(k, v);
        const status = res.statusCode ?? 0;
        const noBody = status === 204 || status === 304;
        resolve(new Response(noBody ? null : Buffer.concat(parts), { status, headers: h }));
      });
    });
    req.on('error', reject);
    pipeline(fs.createReadStream(file), req).catch(reject);
  });
}

/** Bytes [start, endExclusive) of a whole-object answer, reading no further than needed. */
async function readPrefix(res: Response, start: number, endExclusive: number, op: string): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let pos = 0;
  const reader = res.body.getReader();
  try {
    while (pos < endExclusive) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      const from = Math.max(0, start - pos);
      const to = Math.min(chunk.length, endExclusive - pos);
      if (to > from) parts.push(chunk.subarray(from, to));
      pos += chunk.length;
    }
  } catch (e) {
    throw new Transient(0, null, `${op}: the answer was cut (${errCode(e)})`);
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts);
}
