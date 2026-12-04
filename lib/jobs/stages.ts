// The stages of a job, in order (REQ-PROD-49). 'approval' is not run by a worker: a manual job waits
// there in 'waiting_approval' (REQ-TECH-50); an autopilot job skips it (REQ-PROD-36). A revision
// (REQ-PROD-54) starts from the revised job's saved results, its approved timeline among them: it
// screens the revision text, then re-runs scene code, voice, render and check. The database holds the
// same three lists (supabase/migrations/*_jobs.sql, jobs_guard_update).

export const STAGES = ['screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check'] as const;
export type Stage = (typeof STAGES)[number];
export type WorkerStage = Exclude<Stage, 'approval'>;
export type Flow = 'manual' | 'autopilot';
export type JobKind = 'first' | 'revision';
export type JobState = 'queued' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'refused';

/** The stages a job of this kind and flow goes through, in order. */
export function stagesFor(flow: Flow, kind: JobKind): Stage[] {
  if (kind === 'revision') return ['screen', 'scene_code', 'voice', 'render', 'check'];
  return STAGES.filter((s) => s !== 'approval' || flow === 'manual');
}

/** REQ-PROD-53: screening is ViralFarm's cost, never reserved against or charged to a cap. */
export const isChargedStage = (stage: WorkerStage): boolean => stage !== 'screen';

/** The stage after `stage` for this kind and flow, or null after the last. */
export function nextStage(flow: Flow, kind: JobKind, stage: Stage): Stage | null {
  const list = stagesFor(flow, kind);
  const i = list.indexOf(stage);
  if (i < 0) throw new Error(`${stage} is not a stage of a ${kind} ${flow} job`);
  return i + 1 < list.length ? list[i + 1] : null;
}
