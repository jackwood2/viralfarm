// The ProjectStore suite (tests/helpers/project-store-suite.ts) on the implementations that need no network: the local
// folder, and SupabaseProjectStore against the local stand-in of Supabase's Storage API (tests/helpers/storage-standin.ts,
// shaped as measured on the real project). The same suite on the real project is in tests/req-tech-90.spec.ts
// (SUPABASE_REMOTE_TESTS=1).
import fs from 'node:fs';
import { LocalDirProjectStore, SupabaseProjectStore } from '../lib/projects';
import { projectStoreSuite } from './helpers/project-store-suite';
import { startStorageStandIn } from './helpers/storage-standin';
import { tempDir } from './helpers/projects-fakes';

projectStoreSuite('LocalDirProjectStore (a folder)', async () => {
  const root = tempDir('store-suite');
  return { store: new LocalDirProjectStore(root), cleanup: async () => fs.rmSync(root, { recursive: true, force: true }) };
}, { bigBytes: 8 * 1024 * 1024, listCount: 25 });

projectStoreSuite('SupabaseProjectStore on the local Storage stand-in', async () => {
  const api = await startStorageStandIn({ pageSize: 7 });
  const bucket = 'vf-test-suite';
  await SupabaseProjectStore.ensurePrivateBucket({ url: api.url, secretKey: api.secret, bucket }, { fileSizeLimit: 50 * 1024 * 1024 });
  const store = new SupabaseProjectStore({ url: api.url, secretKey: api.secret, bucket, retryBaseMs: 1 });
  return { store, cleanup: () => api.close() };
}, { bigBytes: 8 * 1024 * 1024, listCount: 25 });
