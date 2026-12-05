// Waits until the local test database accepts connections. Used by `npm run db:up`.
import pg from 'pg';
const url = process.env.DATABASE_URL || 'postgres://viralfarm:viralfarm_local_only@127.0.0.1:54329/viralfarm_test';
for (let i = 0; i < 60; i++) {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {}); // a connection that fails mid-use fails its statement; it never ends the process
  try { await c.connect(); await c.query('select 1'); await c.end(); console.log('database ready'); process.exit(0); }
  catch { try { await c.end(); } catch {} await new Promise((r) => setTimeout(r, 500)); }
}
console.error('database did not become ready'); process.exit(1);
