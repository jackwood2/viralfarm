// The control plane's side of a job, as library calls (no HTTP routes here): submitting an idea (a job and its
// saved input) and approving an edited timeline (REQ-PROD-04, 18, 19; REQ-TECH-50).
import { randomUUID } from 'node:crypto';
import { validateTimeline, type Timeline, type TimelineBounds } from '../agent';
import { approveTimeline, createJob, readJob, type DecisionResult, type Flow, type Job } from '../jobs';
import type { Db } from '../ledger';
import { approvedTimelineRef, inputRef, jsonBuffer, jsonFile, type StageStore } from './storage';

/** Creates a first-generation job and saves the idea where the screen and timeline stages read it. */
export async function submitIdea(
  db: Db,
  store: StageStore,
  input: { channelId: string; projectId: string; flow: Flow; idea: string; creatorId?: string },
): Promise<Job> {
  const idea = input.idea.trim();
  if (!idea) throw new Error('an idea needs some text');
  const job = await createJob(db, { channelId: input.channelId, projectId: input.projectId, flow: input.flow, kind: 'first', creatorId: input.creatorId });
  // Saved before any worker can run the job's first stage: a claim needs the job to be queued, which it is
  // now, but screening reads this file; if saving fails the job stays queued and its screen attempt fails.
  await store.put(inputRef(job.id), new Map([['idea.txt', Buffer.from(idea)]]));
  return job;
}

/** The timeline the job's timeline stage proposed, for the creator to read and edit. */
export async function proposedTimeline(db: Db, store: StageStore, jobId: string): Promise<Timeline> {
  const job = await readJob(db, jobId);
  const ref = job?.results.timeline?.resultRef;
  if (!ref) throw new Error(`job ${jobId} has no proposed timeline`);
  return jsonFile<Timeline>(await store.get(ref), 'timeline.json', ref);
}

/**
 * The creator approves the (edited) timeline: it is validated like the model's (REQ-TECH-54), saved, and the job
 * moves on to scene code. An invalid edit is refused with the reasons and changes nothing.
 */
export async function approveEditedTimeline(
  db: Db,
  store: StageStore,
  input: { jobId: string; creatorId: string; timeline: unknown; bounds: TimelineBounds },
): Promise<DecisionResult | { ok: false; reason: 'invalid_timeline'; reasons: string[] }> {
  const t = validateTimeline(input.timeline, input.bounds);
  if (!t.valid) return { ok: false, reason: 'invalid_timeline', reasons: t.reasons };
  // a ref of its own per approval, so a retried approval never reads an earlier edit
  const ref = await store.put(approvedTimelineRef(input.jobId, randomUUID()), new Map([['timeline.json', jsonBuffer(t.timeline)]]));
  return approveTimeline(db, { jobId: input.jobId, approvedTimelineRef: ref, creatorId: input.creatorId });
}
