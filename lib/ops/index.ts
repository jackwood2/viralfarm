// Watching the system (REQ-TECH-61 to 66): the health report, the job history, the cost report, alert
// delivery, the structured logger and the scheduler. Tables: supabase/migrations/*_ops.sql.
export {
  loadOpsConfig,
  checkWebhookUrl,
  type OpsConfig,
  PLACEHOLDER_OPEN_RESERVATION_WARN_SECONDS,
  PLACEHOLDER_ALERT_DELIVERY_TIMEOUT_MS,
  PLACEHOLDER_ALERT_RETRY_BASE_SECONDS,
  PLACEHOLDER_ALERT_RETRY_MAX_SECONDS,
  PLACEHOLDER_ALERT_DELIVERY_BATCH,
  PLACEHOLDER_ALERT_BLOCKING_ATTEMPTS,
  PLACEHOLDER_EXPIRE_LEASES_INTERVAL_SECONDS,
  PLACEHOLDER_SWEEP_STALE_JOBS_INTERVAL_SECONDS,
  PLACEHOLDER_DELIVER_ALERTS_INTERVAL_SECONDS,
  PLACEHOLDER_TASK_TIMEOUT_SECONDS,
  PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_MICROS,
  PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_PPM,
  PLACEHOLDER_UNCONFIRMED_CALLS_WARN_SECONDS,
  PLACEHOLDER_CHARGE_PENDING_INTERVAL_SECONDS,
  PLACEHOLDER_EXPIRE_PURCHASES_INTERVAL_SECONDS,
  PLACEHOLDER_RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS,
  loadCreditsTaskConfig,
  type CreditsTaskConfig,
  PLACEHOLDER_SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS,
  PLACEHOLDER_PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS,
  loadProjectsTaskConfig,
  type ProjectsTaskConfig,
} from './config';
export { createLogger, createEventLog, MESSAGE_MAX, type Log, type LogLevel, type LogFields, type Logger, type LoggerOptions, type Literal, type LogEvent, type EventLog } from './log';
export { health, type HealthReport, type HealthOptions, type FailureShare, type TaskHealth } from './health';
export { jobHistory, type JobHistory, type HistoryEvent, type HistoryEventKind } from './history';
export { costReport, type CostReport, type CostFigures, type StageCost, type FinishedJobsSummary, type ProviderCallsLine } from './costs';
export { reconcileProviderTotals, type ReconcileInput, type ReconcileResult } from './reconcile';
export { deliverAlerts, alertPayload, backoffSeconds, ALERT_SENTENCES, AGENT_REPORT_ALERT, alertingProblemReporter, type AlertPayload, type SafeValue, type DeliverOptions, type DeliverResult } from './alerts';
export {
  createScheduler,
  runScheduler,
  opsTasks,
  creditsTasks,
  projectsTasks,
  realClock,
  errorText,
  poolNeeded,
  type Scheduler,
  type ScheduledTask,
  type SchedulerClock,
  type SchedulerOptions,
  type RunOutcome,
  type TaskSummary,
} from './scheduler';
// Chaos finding 5: heartbeats of every program, and the scheduler's watch over them.
export { startHeartbeat, heartbeatEveryMs, type Heartbeat, type HeartbeatOptions } from './heartbeat';
export { watchTasks, watchPrograms, loadWatchConfig, WATCH_DEFAULTS, type WatchConfig } from './watch';
