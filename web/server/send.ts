// Turning what a page posts into lib/projects' input, field by field: nothing the browser sends is passed on whole, and
// no id but the project's (checked against the creator signed in by lib/projects) is taken from it.
import { requestRemake, sendInput, type SendInput, type SendResult, type Wants } from '@backend/projects';
import { HttpError, UUID } from './http';
import { pool } from './db';
import { store } from './store';
import { ServiceScreener } from './screener';
import { MESSAGE_MAX_CHARS } from './constants';

export function wantsOf(v: unknown): Wants {
  if (v === 'intermediate' || v === 'plan') return 'intermediate';
  if (v === 'video') return 'video';
  throw new HttpError(400, 'Say what you want back: a plan first, or the video.');
}

export function textOf(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'Write something to send.');
  if (v.length > MESSAGE_MAX_CHARS) throw new HttpError(400, `Please keep a message under ${MESSAGE_MAX_CHARS} characters.`);
  return v.trim();
}

export function referenceIdsOf(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 20 || v.some((x) => typeof x !== 'string' || !UUID.test(x))) throw new HttpError(400, 'Not a list of your pictures.');
  return v.length ? (v as string[]) : undefined;
}

/** What a page may send: an idea, an answer, a change (notes), a resume, or "make an earlier version again". */
export function inputFrom(b: Record<string, unknown>): SendInput | { kind: 'remake'; version: number } {
  switch (b.kind) {
    case 'idea':
      return { kind: 'idea', text: textOf(b.text), wants: wantsOf(b.wants), referenceIds: referenceIdsOf(b.referenceIds) };
    case 'answer':
      return { kind: 'answer', text: textOf(b.text), wants: wantsOf(b.wants) };
    case 'notes':
      return { kind: 'notes', text: textOf(b.text), wants: wantsOf(b.wants), referenceIds: referenceIdsOf(b.referenceIds) };
    case 'resume':
      return { kind: 'resume' };
    case 'remake': {
      const n = b.version;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new HttpError(400, 'Which version?');
      // REQ-PROD-75 / 69: an earlier version is made again from its saved code by the render tool, at the price of a
      // render (lib/projects' requestRemake); the agent is not asked.
      return { kind: 'remake', version: n };
    }
    default:
      throw new HttpError(400, 'Unknown kind of message.');
  }
}

export interface SendAnswer {
  ok: boolean;
  outcome: 'queued' | 'refused' | 'no_credits' | 'screening_failed' | 'not_remakeable' | 'already_latest';
  message: string;
}

export async function send(projectId: string, creatorId: string, input: SendInput | { kind: 'remake'; version: number }): Promise<SendAnswer> {
  if (input.kind === 'remake') {
    const r = await requestRemake({ db: pool() }, { projectId, creatorId, version: input.version });
    if (r.ok) return { ok: true, outcome: 'queued', message: `Making version ${input.version} again. It costs a render.` };
    if (r.reason === 'no_credits') return { ok: false, outcome: 'no_credits', message: 'Your credit balance is at zero. Add credits, then ask again.' };
    if (r.reason === 'already_latest') return { ok: false, outcome: 'already_latest', message: 'That version is already the latest video.' };
    return { ok: false, outcome: 'not_remakeable', message: 'That version was never made into a video, so it cannot be made again.' };
  }
  const r: SendResult = await sendInput({ db: pool(), store: store(), screener: new ServiceScreener() }, { projectId, creatorId, input });
  if (r.ok) return { ok: true, outcome: 'queued', message: 'Sent. The agent is on it.' };
  if (r.reason === 'refused') return { ok: false, outcome: 'refused', message: `Not sent to the agent: ${r.message}` };
  if (r.reason === 'no_credits') return { ok: false, outcome: 'no_credits', message: 'Your credit balance is at zero. Add credits, then send this again.' };
  return { ok: false, outcome: 'screening_failed', message: 'We could not check your message just now. Please send it again in a moment. The team has been told.' };
}
