// Jobs (REQ-TECH-45 to 51; REQ-PROD-49, 50, 56). See supabase/migrations/*_jobs.sql for the tables
// and docs/research/job-queue-patterns.md for the design.
export { loadJobsConfig, MAX_ATTEMPTS, type JobsConfig } from './config';
export { STAGES, nextStage, isChargedStage, type Stage, type WorkerStage, type Flow, type JobKind, type JobState } from './stages';
export {
  JobsError,
  createJob,
  readJob,
  claimNextStage,
  unblockJobs,
  renewLease,
  finishStage,
  failAttempt,
  reportRefusal,
  approveTimeline,
  discardTimeline,
  expireLeases,
  sweepStaleJobs,
  type Job,
  type Claim,
  type StageResult,
  type StageCost,
  type StaleReason,
  type CreateJobInput,
  type ClaimInput,
  type HolderRef,
  type FinishInput,
  type FinishResult,
  type FailInput,
  type RefusalInput,
  type DecisionResult,
} from './jobs';
