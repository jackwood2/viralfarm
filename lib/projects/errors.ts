export type ProjectsErrorCode =
  | 'config' // a setting is missing or malformed
  | 'invalid' // the caller passed something malformed
  | 'not_found' // no such project (or not this creator's)
  | 'not_allowed' // the project's state does not allow this now
  | 'no_credits' // the balance is zero or below: nothing is sent (REQ-PROD-62)
  | 'limit' // a storage limit (REQ-PROD-69, REQ-TECH-74)
  | 'refused_file' // a file is not what it claims to be (an image, an mp4)
  | 'lease_lost' // the worker no longer holds the project: its writes are refused
  | 'stopped' // the creator stopped the turn (REQ-PROD-74)
  | 'handed_over'; // the worker is stopping: the turn was handed over at a save point (ProjectWorker.drain)

export class ProjectsError extends Error {
  constructor(
    message: string,
    readonly code: ProjectsErrorCode,
  ) {
    super(message);
    this.name = 'ProjectsError';
  }
}
