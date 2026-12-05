// The settings lib/projects reads, in the style of lib/credits/config.ts. None has a default: each is read
// from the environment (or the `env` a caller passes) when it is needed, and a missing or malformed value
// fails loudly naming it. Tests state their own values; none of them is a product decision.
import { ProjectsError } from './errors';

export type Env = Record<string, string | undefined>;

export type ProjectSetting =
  | 'REFERENCE_MAX_PIXELS' // REQ-PROD-69: a reference picture is reduced to at most this many pixels (width × height) on arrival
  | 'REFERENCE_MAX_COUNT' // REQ-PROD-69: reference pictures kept per project
  | 'CODE_MAX_FILES' // REQ-TECH-74: files in one version of the video's code
  | 'CODE_MAX_FILE_BYTES' // REQ-TECH-74: bytes in one file of the code
  | 'CODE_MAX_TOTAL_BYTES' // REQ-TECH-74: bytes in one version of the code
  | 'VOICE_MAX_FILES' // REQ-TECH-74: voice audio files kept with one version
  | 'VOICE_MAX_FILE_BYTES' // REQ-TECH-74: bytes in one voice audio file
  | 'VIDEO_MAX_BYTES' // REQ-TECH-74: bytes in the stored video file
  | 'PROJECT_LEASE_MS' // REQ-TECH-75: how long a worker holds a project without renewing; after it, another worker takes it
  | 'MEDIA_LINK_SECONDS'; // REQ-TECH-90: how long a signed link to a creator's video or reference picture works

const ROW: Record<ProjectSetting, string> = {
  REFERENCE_MAX_PIXELS: 'REQ-PROD-69',
  REFERENCE_MAX_COUNT: 'REQ-PROD-69',
  CODE_MAX_FILES: 'REQ-TECH-74',
  CODE_MAX_FILE_BYTES: 'REQ-TECH-74',
  CODE_MAX_TOTAL_BYTES: 'REQ-TECH-74',
  VOICE_MAX_FILES: 'REQ-TECH-74',
  VOICE_MAX_FILE_BYTES: 'REQ-TECH-74',
  VIDEO_MAX_BYTES: 'REQ-TECH-74',
  PROJECT_LEASE_MS: 'REQ-TECH-75',
  MEDIA_LINK_SECONDS: 'REQ-TECH-90',
};

/**
 * Ceilings enforced in code, whatever the setting says. MEDIA_LINK_SECONDS: a signed link is a bearer link for its whole
 * life (whoever holds it can fetch the file), so it must stay short: at most 15 minutes (the Verifier's condition in
 * docs/verification/day2-2026-12-05.md, answer (d); a page renews its link before it runs out).
 */
export const SETTING_CEILING: Partial<Record<ProjectSetting, number>> = {
  MEDIA_LINK_SECONDS: 900,
};

/** A setting as a whole number of at least 1 (and at most its ceiling, if it has one), or a ProjectsError('config') naming it. */
export function readProjectSetting(name: ProjectSetting, env: Env = process.env): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    throw new ProjectsError(`${name} is not set: it has no default (docs/REQUIREMENTS.md ${ROW[name]})`, 'config');
  }
  const s = raw.trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1) {
    throw new ProjectsError(`${name} must be a whole number of at least 1, got "${raw}"`, 'config');
  }
  const ceiling = SETTING_CEILING[name];
  if (ceiling !== undefined && n > ceiling) {
    throw new ProjectsError(`${name} must be at most ${ceiling}, got "${raw}" (a longer link stays usable by whoever holds it)`, 'config');
  }
  return n;
}

export interface CopyOutLimits {
  codeMaxFiles: number;
  codeMaxFileBytes: number;
  codeMaxTotalBytes: number;
  voiceMaxFiles: number;
  voiceMaxFileBytes: number;
  videoMaxBytes: number;
}

export function copyOutLimits(env: Env = process.env): CopyOutLimits {
  return {
    codeMaxFiles: readProjectSetting('CODE_MAX_FILES', env),
    codeMaxFileBytes: readProjectSetting('CODE_MAX_FILE_BYTES', env),
    codeMaxTotalBytes: readProjectSetting('CODE_MAX_TOTAL_BYTES', env),
    voiceMaxFiles: readProjectSetting('VOICE_MAX_FILES', env),
    voiceMaxFileBytes: readProjectSetting('VOICE_MAX_FILE_BYTES', env),
    videoMaxBytes: readProjectSetting('VIDEO_MAX_BYTES', env),
  };
}
