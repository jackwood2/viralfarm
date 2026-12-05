// A small TCP proxy in front of Postgres, so the suite can cut, slow or "restart" the database from the programs' point
// of view without touching the shared Postgres container. Each program gets its own listener (its name: web, worker-a,
// scheduler, ...), so a fault can hit one program or all of them.
//
//   pass       bytes flow
//   delay      every chunk, both ways, waits `ms` first (order kept)
//   blackhole  connections stay open but nothing flows either way (a network partition); new ones are accepted and hang
//   refuse     new connections are closed at once and open ones are cut (the database unreachable)
//   drop()     every open connection is cut once; new ones work (connections dropped)
//   restart(ms) every open connection is cut, new ones are refused for `ms`, then pass (the database restarted)
//
// A watch looks at what a program SENDS (the SQL text is plain in Postgres' wire protocol) and, on a match, runs a
// callback before the chunk is forwarded: the suite kills a program "mid-charge" that way (the insert of a charge has
// left the program but not reached the database).
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';

export type DbMode = { kind: 'pass' } | { kind: 'delay'; ms: number } | { kind: 'blackhole' } | { kind: 'refuse' };

export interface DbWatch { id: string; listener?: string; pattern: RegExp; once?: boolean; onMatch: (listener: string, sql: string) => Promise<void> | void }

interface Conn { client: net.Socket; server: net.Socket; listener: string }

export class DbProxy {
  private listeners = new Map<string, { server: net.Server; port: number; mode: DbMode | null }>();
  private conns = new Set<Conn>();
  private globalMode: DbMode = { kind: 'pass' };
  private changed = new EventEmitter();
  readonly watches: DbWatch[] = [];
  /** Every mode change, for the report. */
  readonly history: { at: number; listener: string; mode: string }[] = [];

  constructor(private readonly target: { host: string; port: number }) { this.changed.setMaxListeners(0); }

  async listen(name: string): Promise<number> {
    const server = net.createServer((client) => this.accept(name, client));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    this.listeners.set(name, { server, port, mode: null });
    return port;
  }

  port(name: string): number { const l = this.listeners.get(name); if (!l) throw new Error(`no proxy listener ${name}`); return l.port; }

  /** The mode for one listener, or (listener omitted) for all of them. null for a listener: follow the global mode. */
  set(mode: DbMode | null, listener?: string): void {
    if (listener) { const l = this.listeners.get(listener); if (l) l.mode = mode; }
    else this.globalMode = mode ?? { kind: 'pass' };
    this.history.push({ at: Date.now(), listener: listener ?? '*', mode: mode ? JSON.stringify(mode) : 'follow' });
    if ((mode?.kind ?? 'pass') === 'refuse') for (const c of [...this.conns]) if (!listener || c.listener === listener) this.cut(c);
    this.changed.emit('change');
  }

  drop(listener?: string): number {
    let k = 0;
    for (const c of [...this.conns]) if (!listener || c.listener === listener) { this.cut(c); k += 1; }
    this.history.push({ at: Date.now(), listener: listener ?? '*', mode: 'drop' });
    return k;
  }

  async restart(ms: number, listener?: string): Promise<void> {
    this.set({ kind: 'refuse' }, listener);
    await new Promise((r) => setTimeout(r, ms));
    this.set(listener ? null : { kind: 'pass' }, listener);
  }

  openConnections(listener?: string): number { return [...this.conns].filter((c) => !listener || c.listener === listener).length; }

  private modeOf(listener: string): DbMode { return this.listeners.get(listener)?.mode ?? this.globalMode; }

  private cut(c: Conn): void {
    this.conns.delete(c);
    c.client.destroy();
    c.server.destroy();
  }

  private accept(name: string, client: net.Socket): void {
    client.on('error', () => {});
    if (this.modeOf(name).kind === 'refuse') { client.destroy(); return; }
    const server = net.connect(this.target.port, this.target.host);
    server.on('error', () => {});
    const c: Conn = { client, server, listener: name };
    this.conns.add(c);
    const end = () => { if (this.conns.has(c)) this.cut(c); };
    client.on('close', end);
    server.on('close', end);
    this.pipe(c, client, server, true);
    this.pipe(c, server, client, false);
  }

  private pipe(c: Conn, from: net.Socket, to: net.Socket, fromProgram: boolean): void {
    let chain: Promise<void> = Promise.resolve();
    from.on('data', (buf: Buffer) => {
      from.pause();
      chain = chain.then(async () => {
        if (fromProgram && this.watches.length) {
          const text = buf.toString('latin1');
          for (const w of [...this.watches]) {
            if (w.listener && w.listener !== c.listener) continue;
            if (!w.pattern.test(text)) continue;
            if (w.once) this.watches.splice(this.watches.indexOf(w), 1);
            try { await w.onMatch(c.listener, text); } catch { /* the watch's own business */ }
          }
        }
        for (;;) {
          if (!this.conns.has(c)) return;
          const m = this.modeOf(c.listener);
          if (m.kind === 'blackhole') { await new Promise<void>((r) => { const t = setTimeout(r, 200); this.changed.once('change', () => { clearTimeout(t); r(); }); }); continue; }
          if (m.kind === 'refuse') { this.cut(c); return; }
          if (m.kind === 'delay') await new Promise((r) => setTimeout(r, m.ms));
          break;
        }
        if (this.conns.has(c) && !to.destroyed) to.write(buf);
      }).finally(() => { if (!from.destroyed) from.resume(); });
    });
  }

  async close(): Promise<void> {
    for (const c of [...this.conns]) this.cut(c);
    for (const l of this.listeners.values()) await new Promise<void>((r) => l.server.close(() => r()));
    this.listeners.clear();
  }
}
