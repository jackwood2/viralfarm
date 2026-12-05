// lib/projects: the control plane for a video project (v1.4-proposed: REQ-PROD-63 to 69, REQ-TECH-74 to 77).
// See README.md here and supabase/migrations/20261204070000_projects.sql.
export * from './types';
export { ProjectsError, type ProjectsErrorCode } from './errors';
export { CREATOR_TAG, escapeCreatorText, creatorBlock } from './creator-text';
export { readProjectSetting, copyOutLimits, type ProjectSetting, type CopyOutLimits, type Env } from './config';
export {
  LocalDirProjectStore, assertKey, keys, isMissingObject, removeProjectFiles, MissingObjectError,
  type ProjectStore, type MediaLink, type MediaLinkSigner,
} from './store';
export { SupabaseProjectStore, StorageRequestError, projectStoreFromEnv, mediaLinkSeconds, type SupabaseProjectStoreOptions } from './supabase-store';
export { FfmpegMedia, imageInfo, fitWithin, looksLikeMp4, pictureStructureFault, MAX_DECODE_PIXELS, type ImageShrinker, type FrameExtractor, type ImageInfo, type ImageFormat } from './media';
export { PostgresSessionRecordStore, sessionResumable, type PostgresSessionRecordStoreOptions } from './sessions';
export { copyOut, restoreVersion, takeVideo, CODE_EXTENSIONS, VOICE_EXTENSIONS, VOICE_WORDS_SUFFIX, type ManifestEntry, type CopyOut } from './workspace';
export {
  createProject,
  addReference,
  sendInput,
  projectState,
  codeVersion,
  crashReports,
  refundCrash,
  PAUSED_MESSAGE,
  ScreeningUnavailable,
  type Screener,
  type ScreeningRequest,
  type ScreeningVerdict,
  type SendDeps,
  type SendResult,
  type AddReferenceDeps,
  type ProjectState,
  type CreatorAction,
  type CrashReport,
} from './projects';
export { ProjectWorker, purgeDeleted, sweepStrays, type ProjectWorkerOptions, type RunOnceResult } from './worker';
export { filmFileRefusal, filmRulesText, MAX_FOLDER_DEPTH, PLAIN_NAME, type FilmLimits } from './film-rules';
export {
  listProjects,
  conversation,
  codeVersions,
  readVideo,
  readReference,
  videoLink,
  referenceLink,
  type VideoLink,
  type ReferenceLink,
  type ProjectListItem,
  type ConversationItem,
  type CodeVersionItem,
  type VideoRead,
} from './read';
