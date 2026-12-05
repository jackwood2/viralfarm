// Sets up the project files' bucket on Supabase Storage (REQ-TECH-90): one PRIVATE bucket, named by PROJECT_STORE_BUCKET,
// with a per-file size limit. Idempotent: run again, it changes only what differs (a bucket found public is made private).
// It never deletes anything, writes no storage policy (none is wanted: only the back end, with the secret key, reads or
// writes the bucket), and changes no project setting.
//
// Settings: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (the secret key), PROJECT_STORE_BUCKET, and PROJECT_STORE_FILE_LIMIT_MB
// (the largest file, in MiB; it cannot be above the project's global limit, 50 MB on the Free plan). Load only the
// settings it needs, e.g.
//   (set -a; . <(grep '^SUPABASE_' .env); set +a; PROJECT_STORE_BUCKET=project-files PROJECT_STORE_FILE_LIMIT_MB=50 npx tsx tools/storage/setup-supabase.ts)
// Prints only the bucket's name and what it did: no key, no URL, no project reference.
import { SupabaseProjectStore } from '../../lib/projects';

async function main(): Promise<void> {
  const need = (name: string) => {
    const v = process.env[name]?.trim();
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const url = need('SUPABASE_URL');
  const secretKey = need('SUPABASE_SERVICE_ROLE_KEY');
  const bucket = need('PROJECT_STORE_BUCKET');
  const mb = Number(need('PROJECT_STORE_FILE_LIMIT_MB'));
  if (!Number.isSafeInteger(mb) || mb < 1) throw new Error('PROJECT_STORE_FILE_LIMIT_MB must be a whole number of MiB, at least 1');
  const r = await SupabaseProjectStore.ensurePrivateBucket({ url, secretKey, bucket }, { fileSizeLimit: mb * 1024 * 1024 });
  const did = r.created ? 'created' : r.changed.length ? `already there; changed ${r.changed.join(', ')}` : 'already there, unchanged';
  console.log(`bucket ${r.bucket}: ${did}; private; per-file limit ${mb} MiB (${r.fileSizeLimit} bytes)`);
}

main().catch((e: Error) => {
  // The store's errors carry no key or URL; the message is printed, the stack is not.
  console.error(`setup-supabase: ${e?.message ?? String(e)}`);
  process.exit(1);
});
