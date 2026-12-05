// Run by tests/project-store-supabase.spec.ts with `node --expose-gc --import tsx`: puts a large file through
// SupabaseProjectStore and reads it back to a file, against the Storage stand-in running in the PARENT process (so the
// server's buffers are not counted here), and prints the most memory held in array buffers during each, sampled every few
// milliseconds after a full garbage collection (so chunks already let go are not counted). A store that held the object
// whole would show at least its size.
import { SupabaseProjectStore } from '../../lib/projects';

const [url, secret, bucket, file, key, dest] = process.argv.slice(2);
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');

async function peak(fn: () => Promise<void>): Promise<number> {
  gc!();
  const base = process.memoryUsage().arrayBuffers;
  let max = base;
  const t = setInterval(() => {
    gc!();
    max = Math.max(max, process.memoryUsage().arrayBuffers);
  }, 5);
  try {
    await fn();
  } finally {
    clearInterval(t);
  }
  return max - base;
}

(async () => {
  const store = new SupabaseProjectStore({ url, secretKey: secret, bucket, retryBaseMs: 1 });
  const up = await peak(() => store.put(key, { path: file }));
  const down = await peak(() => store.getToFile(key, dest));
  process.stdout.write(JSON.stringify({ up, down }));
})().catch((e) => {
  process.stderr.write(String((e as Error)?.message ?? e));
  process.exit(1);
});
