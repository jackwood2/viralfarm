// The voice tool on ElevenLabs (REQ-PROD-61, 62). See README.md.
export { ElevenLabsVoice, type ElevenLabsVoiceOptions, type VoiceLogEntry } from './tool';
export { readVoiceConfig, VoiceConfigError, ELEVENLABS_API, type VoiceConfig, type Env } from './config';
export { groupWords, estimateWords, checkAlignment, AlignmentError, type Word, type CharacterAlignment } from './words';
export { speakOnce, wavSeconds, mp3Seconds, notSentCode, NOT_SENT_CODES, type Attempt, type SpeakRequest } from './elevenlabs';
