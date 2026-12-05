// lib/projects: the control plane for a video project (v1.4-proposed: REQ-PROD-63 to 69, REQ-TECH-74 to 77).
// See README.md here and supabase/migrations/20261204070000_projects.sql.
export * from './types';
export { ProjectsError, type ProjectsErrorCode } from './errors';
export { CREATOR_TAG, escapeCreatorText, creatorBlock } from './creator-text';
export { readProjectSetting, copyOutLimits, SETTING_CEILING, type ProjectSetting, type CopyOutLimits, type Env } from './config';
export {
  LocalDirProjectStore, assertKey, keys, isMissingObject, removeProjectFiles, MissingObjectError,
  type ProjectStore, type MediaLink, type MediaLinkSigner,
} from './store';
export { SupabaseProjectStore, StorageRequestError, projectStoreFromEnv, mediaLinkSeconds, type SupabaseProjectStoreOptions } from './supabase-store';
export { FfmpegMedia, imageInfo, fitWithin, looksLikeMp4, pictureStructureFault, MAX_DECODE_PIXELS, type ImageShrinker, type FrameExtractor, type ImageInfo, type ImageFormat } from './media';
export { PostgresSessionRecordStore, sessionResumable, recordGap, mayPass, RecordIncomplete, type PostgresSessionRecordStoreOptions } from './sessions';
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
  STOPPED_MESSAGE,
  BUSY_MESSAGE,
  BLOCKED_MESSAGE,
  SEND_HOLD_SECONDS,
  requestStop,
  requestRemake,
  remakeableVersions,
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
  type StopResult,
  type RemakeResult,
} from './projects';
export { ProjectWorker, purgeDeleted, sweepStrays, renderArgsOf, STOP_POLL_MS, HANDED_OVER_MESSAGE, type ProjectWorkerOptions, type RunOnceResult } from './worker';
export {
  deleteProject, removeProjectContent, removeDeletedProjectsContent, deleteRemovesContent, DELETE_STOP_WAIT_MS,
  type DeleteDeps, type DeleteResult,
} from './delete';
export { mediaUsage, type MediaUsageRow } from './usage';
export { LocalLinkSigner, openLocalLink, type LocalLinkSignerOptions } from './local-links';
export { filmFileRefusal, filmRulesText, MAX_FOLDER_DEPTH, PLAIN_NAME, type FilmLimits } from './film-rules';
export {
  listProjects,
  conversation,
  codeVersions,
  readVideo,
  readReference,
  videoLink,
  referenceLink,
  currentStep,
  STEP_LABELS,
  STEP_WAITING,
  STEP_STARTING,
  STEP_WORKING,
  STEP_STOPPING,
  STEP_REMAKING,
  type VideoLink,
  type ReferenceLink,
  type ProjectListItem,
  type ConversationItem,
  type CodeVersionItem,
  type VideoRead,
} from './read';
export { blockCreator, unblockCreator, blockState, isBlocked, type BlockActor, type BlockState, type BlockResult } from './block';
