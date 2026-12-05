// How the remote test files (SUPABASE_REMOTE_TESTS=1) reach the real Supabase database: over TLS with the server's
// certificate CHECKED, as lib/db does for every back-end process (lib/db/README.md, "TLS"): DATABASE_CA_FILE names the
// project's CA certificate (Supabase: Database Settings, SSL Configuration; docs/setup/database-certificate.md), host
// name included. Without it the remote tests refuse to connect, unless DATABASE_TLS_INSECURE=1 says, for a local check
// only, that the certificate may go unchecked. One rule for the tests and the processes they start.
import { databaseTls } from '../../lib/db';

/** pg's `ssl` option for the remote database at `url`, from DATABASE_CA_FILE (or DATABASE_TLS_INSECURE=1). */
export function remoteSsl(url: string) {
  return databaseTls(url, process.env);
}

/** The settings a child process (worker, web app) needs to reach the remote database the same way. */
export function remoteTlsEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (process.env.DATABASE_CA_FILE) out.DATABASE_CA_FILE = process.env.DATABASE_CA_FILE;
  if (process.env.DATABASE_TLS_INSECURE) out.DATABASE_TLS_INSECURE = process.env.DATABASE_TLS_INSECURE;
  return out;
}
