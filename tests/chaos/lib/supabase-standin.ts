// "Supabase" for the chaos suite: one address (SUPABASE_URL) that sends /auth/v1/* to tests/helpers/auth-standin.ts and
// /storage/v1/* to tests/helpers/storage-standin.ts, as one Supabase project serves both. Storage requests pass through a
// fault layer the suite controls: slow, fail (503), hang, no space (uploads refused), or LIE (an upload answered 200
// but not stored; a download with its bytes changed). A hook runs before a matching request is forwarded, so the suite
// can kill a program in the middle of a save.
//
// What "no space" looks like on Supabase Storage is not in docs/evidence: the stand-in answers an upload as its other
// errors are shaped (HTTP 400, the real status in the body), statusCode "507", error "InsufficientStorage". An
// assumption, stated in tests/chaos/README.md.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthStandIn } from '../../helpers/auth-standin';
import { startStorageStandIn, type StorageStandIn } from '../../helpers/storage-standin';

export type StoreFault =
  | { kind: 'slow'; ms: number }
  | { kind: 'fail' }
  | { kind: 'hang' }
  | { kind: 'nospace' }
  | { kind: 'lie_upload' }
  | { kind: 'lie_read' };

export interface StoreFaultRule { id: string; match: (r: { method: string; path: string }) => boolean; fault: StoreFault; times?: number }

export interface SupabaseStandIn {
  url: string;
  auth: AuthStandIn;
  storage: StorageStandIn;
  rules: StoreFaultRule[];
  onStorage: ((r: { method: string; path: string }) => Promise<void> | void) | null;
  /** Storage requests seen (method, path, status or 'fault:<kind>'). */
  seen: { at: number; method: string; path: string; result: string }[];
  close(): Promise<void>;
}

export const isUpload = (method: string, path: string) => (method === 'POST' || method === 'PUT') && /^\/storage\/v1\/object\/(?!sign|move|copy|list)/.test(path);

export async function startSupabaseStandIn(): Promise<SupabaseStandIn> {
  const auth = new AuthStandIn();
  await auth.start();
  const storage = await startStorageStandIn();
  const rules: StoreFaultRule[] = [];
  const used = new Map<string, number>();
  const seen: SupabaseStandIn['seen'] = [];
  const sockets = new Set<import('node:net').Socket>();
  const authBase = { value: auth.url };
  const self: SupabaseStandIn ={ url: '', auth, storage, rules, onStorage: null, seen, close: async () => {} };

  const forward = (req: http.IncomingMessage, res: http.ServerResponse, base: string, transform?: (b: Buffer) => Buffer) => {
    const t = new URL(base);
    const up = http.request({ hostname: t.hostname, port: Number(t.port), method: req.method, path: req.url, headers: { ...req.headers, host: t.host } }, (r) => {
      if (!transform) { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); return; }
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => {
        const body = transform(Buffer.concat(chunks));
        const h = { ...r.headers };
        delete h['content-length'];
        res.writeHead(r.statusCode ?? 502, { ...h, 'content-length': String(body.length) });
        res.end(body);
      });
    });
    up.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
    req.pipe(up);
  };

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path.startsWith('/auth/v1')) return forward(req, res, authBase.value);
    if (!path.startsWith('/storage/v1')) { res.writeHead(404); res.end(); return; }
    const method = req.method ?? 'GET';
    void (async () => {
      if (self.onStorage) { try { await self.onStorage({ method, path }); } catch { /* the hook's business */ } }
      const rule = rules.find((r) => r.match({ method, path }) && (r.times === undefined || (used.get(r.id) ?? 0) < r.times));
      const fault = rule?.fault ?? null;
      if (rule) used.set(rule.id, (used.get(rule.id) ?? 0) + 1);
      seen.push({ at: Date.now(), method, path, result: fault ? `fault:${fault.kind}` : 'forwarded' });
      if (fault?.kind === 'slow') await new Promise((r) => setTimeout(r, fault.ms));
      if (fault?.kind === 'fail') { req.resume(); res.writeHead(503, { 'content-type': 'text/plain' }); res.end('chaos: unavailable'); return; }
      if (fault?.kind === 'hang') { req.resume(); await new Promise<void>((r) => res.once('close', () => r())); return; }
      if (fault?.kind === 'nospace' && isUpload(method, path)) {
        req.resume();
        const body = JSON.stringify({ statusCode: '507', error: 'InsufficientStorage', message: 'No space left on the store', code: 'InsufficientStorage' });
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (fault?.kind === 'lie_upload' && isUpload(method, path)) {
        req.resume();
        req.once('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ Key: path.replace('/storage/v1/object/', ''), Id: '00000000-0000-4000-8000-000000000000' })); });
        return;
      }
      if (fault?.kind === 'lie_read' && method === 'GET' && /^\/storage\/v1\/object\/(?!sign|list)/.test(path)) {
        return forward(req, res, storage.url, (b) => { const c = Buffer.from(b); for (let i = 0; i < c.length; i += 97) c[i] ^= 0xff; return c; });
      }
      forward(req, res, storage.url);
    })();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The auth stand-in names itself in what it issues (iss) and links: it must name the project's one address.
  const authDirect = auth.url;
  auth.url = self.url;
  const forwardAuth = authDirect;
  authBase.value = forwardAuth;
  self.close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await storage.close();
    await auth.stop();
  };
  return self;
}
