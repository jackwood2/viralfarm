// The projects' file store, shared with the worker (tools/worker/run-worker.ts) through PROJECT_STORE_DIR.
//
// SEAM (REQ-TECH-90): lib/projects' Supabase Storage store (SupabaseProjectStore, projectStoreFromEnv) is being added by
// another agent and is not committed; when it is, return it here and the worker's store from the same settings.
import { LocalDirProjectStore, type ProjectStore } from '@backend/projects';
import { config } from './config';

export function store(): ProjectStore {
  const g = globalThis as unknown as { __viralfarmStore?: ProjectStore };
  if (!g.__viralfarmStore) g.__viralfarmStore = new LocalDirProjectStore(config().storeDir);
  return g.__viralfarmStore;
}
