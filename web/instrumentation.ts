// Next.js runs register() once when a server process starts. Chaos finding 5: the web server's heartbeat starts here, so
// the scheduler's watch tells the team when the web server dies or is missing (lib/ops/watch.ts). Node runtime only.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (!process.env.DATABASE_URL && !process.env.SUPABASE_DB_URL) return;
  const { startWebHeartbeat } = await import('./server/health');
  startWebHeartbeat();
}
