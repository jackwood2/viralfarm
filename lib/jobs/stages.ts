// The stages of a job, in order (REQ-PROD-49). 'approval' is not run by a worker: a manual job waits
// there in 'waiting_approval' (REQ-TECH-50); an autopilot job skips it (REQ-PROD-36).

export const STAGES = ['screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check'] as const;
export type Stage = (typeof STAGES)[number];
export type WorkerStage = Exclude<Stage, 'approval'>;
export type Flow = 'manual' | 'autopilot';
export type JobKind = 'first' | 'revision';
export type JobState = 'queued' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'refused';

/** REQ-PROD-53: screening is ViralFarm's cost, never reserved against or charged to a cap. */
export const isChargedStage = (stage: WorkerStage): boolean => stage !== 'screen';

/** The stage after `stage` in this flow, or null after the last. */
export function nextStage(flow: Flow, stage: Stage): Stage | null {
  const i = STAGES.indexOf(stage);
  for (let k = i + 1; k < STAGES.length; k++) {
    if (STAGES[k] === 'approval' && flow !== 'manual') continue;
    return STAGES[k];
  }
  return null;
}
