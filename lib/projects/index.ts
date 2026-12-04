// lib/projects: the control plane for a video project (v1.4-proposed: REQ-PROD-63 to 69, REQ-TECH-74 to 77).
// See README.md here and supabase/migrations/20261204070000_projects.sql.
export * from './types';
export { ProjectsError, type ProjectsErrorCode } from './errors';
export { readProjectSetting, copyOutLimits, type ProjectSetting, type CopyOutLimits, type Env } from './config';
export { LocalDirProjectStore, assertKey, keys, type ProjectStore } from './store';
export { FfmpegMedia, imageInfo, fitWithin, looksLikeMp4, type ImageShrinker, type FrameExtractor, type ImageInfo, type ImageFormat } from './media';
export { PostgresSessionRecordStore, sessionResumable, type PostgresSessionRecordStoreOptions } from './sessions';
export { copyOut, restoreVersion, takeVideo, CODE_EXTENSIONS, VOICE_EXTENSIONS, type ManifestEntry, type CopyOut } from './workspace';
export {
  createProject,
  addReference,
  sendInput,
  projectState,
  codeVersion,
  crashReports,
  refundCrash,
  PAUSED_MESSAGE,
  type Screener,
  type ScreeningRequest,
  type SendDeps,
  type SendResult,
  type AddReferenceDeps,
  type ProjectState,
  type CreatorAction,
  type CrashReport,
} from './projects';
export { ProjectWorker, purgeDeleted, type ProjectWorkerOptions, type RunOnceResult } from './worker';
