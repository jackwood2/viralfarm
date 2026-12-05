// The projects' file store and the signer of the links to its files (REQ-TECH-90), from the same settings as the worker
// (tools/worker/run-worker.ts): lib/projects' projectStoreFromEnv. PROJECT_STORE=supabase: the private bucket, and links
// signed by Supabase Storage. PROJECT_STORE=local (or PROJECT_STORE_DIR alone; the tests' default): a folder shared with
// the worker, and links signed by lib/projects' LocalLinkSigner (MEDIA_LINK_SECRET) that this app serves at
// /api/media/file (app/api/media/file/route.ts). Either way a link is signed only by lib/projects' videoLink /
// referenceLink, after the ownership check, and each one handed out is counted per creator (project_media_links).
import { LocalDirProjectStore, LocalLinkSigner, projectStoreFromEnv, type MediaLinkSigner, type ProjectStore } from '@backend/projects';
import { config } from './config';

/** Where the app serves a local store's links. */
export const LOCAL_MEDIA_PATH = '/api/media/file';

interface Stores { store: ProjectStore; links: MediaLinkSigner; local: LocalDirProjectStore | null }

function stores(): Stores {
  const g = globalThis as unknown as { __viralfarmStores?: Stores };
  if (!g.__viralfarmStores) {
    const made = projectStoreFromEnv(process.env);
    const local = made.store instanceof LocalDirProjectStore ? made.store : null;
    const links = made.links ?? (local ? new LocalLinkSigner({ store: local, secret: config().mediaSecret, base: LOCAL_MEDIA_PATH }) : null);
    if (!links) throw new Error('the project store signs no links');
    g.__viralfarmStores = { store: made.store, links, local };
  }
  return g.__viralfarmStores;
}

export const store = (): ProjectStore => stores().store;
export const links = (): MediaLinkSigner => stores().links;
/** The local folder store, when that is the store (its links are served by this app); null on Supabase. */
export const localStore = (): LocalDirProjectStore | null => stores().local;
