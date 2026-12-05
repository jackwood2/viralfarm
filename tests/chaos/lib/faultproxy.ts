// A small HTTP proxy in front of a stand-in (Stripe's here), so the suite can make the provider fail, be slow, hang,
// or answer nonsense, for the requests a rule picks. Requests are forwarded as they are, bodies streamed.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type HttpFault = { kind: 'slow'; ms: number } | { kind: 'fail'; status: number } | { kind: 'hang' } | { kind: 'nonsense' };
export interface HttpFaultRule { id: string; match: (r: { method: string; path: string }) => boolean; fault: HttpFault; times?: number }

export interface FaultProxy { url: string; rules: HttpFaultRule[]; seen: { at: number; method: string; path: string; fault: string | null }[]; close(): Promise<void> }

export async function startFaultProxy(target: string): Promise<FaultProxy> {
  const t = new URL(target);
  const rules: HttpFaultRule[] = [];
  const used = new Map<string, number>();
  const seen: FaultProxy['seen'] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0];
    void (async () => {
      const rule = rules.find((r) => r.match({ method, path }) && (r.times === undefined || (used.get(r.id) ?? 0) < r.times));
      if (rule) used.set(rule.id, (used.get(rule.id) ?? 0) + 1);
      const f = rule?.fault ?? null;
      seen.push({ at: Date.now(), method, path, fault: f?.kind ?? null });
      if (f?.kind === 'slow') await new Promise((r) => setTimeout(r, f.ms));
      if (f?.kind === 'fail') { req.resume(); res.writeHead(f.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'api_error', message: 'chaos: failing on purpose' } })); return; }
      if (f?.kind === 'hang') { req.resume(); await new Promise<void>((r) => res.once('close', () => r())); return; }
      if (f?.kind === 'nonsense') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id": 42, "object": ["not", "what", "you", "asked"], "url": null'); return; }
      const up = http.request({ hostname: t.hostname, port: Number(t.port), method, path: req.url, headers: { ...req.headers, host: t.host } }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      up.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
      req.pipe(up);
    })();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    rules, seen,
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
