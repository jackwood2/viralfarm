// The creator's input as the user message of a turn (REQ-PROD-65, 66, 67; REQ-TECH-75): a recap when the conversation
// is new after a lost one; the idea, an answer, notes with every frame mark in words and the marked frames (taken by the
// control plane) attached, or the word to go on; what the creator wants back; references attached as images. The text is sent
// as the client composed it (`client_composed`), so a creator's "/compact" is words, not a command. The creator's own words
// are fenced in one <creator_input> block, escaped (prompt injection: lib/projects/creator-text.ts).
import fs from 'node:fs';
import { formatCredits } from '../credits/money';
import type { CreatorInput, MarkedVideo } from './contract';
import { creatorBlock, escapeCreatorText } from '../projects/creator-text';

type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: ImageMime; data: string } };

/** The picture's type from its first bytes; null for anything the model cannot see. */
export function imageMime(b: Buffer): ImageMime | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const fmtS = (s: number) => `${(Math.round(s * 100) / 100).toFixed(2)} s`;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * A region in words. The contract gives it in fractions of the picture (0 to 1); it is told both as fractions and as
 * pixels of the 1080 x 1920 frame. A region outside the picture is said to be so (the control plane refuses one).
 */
export function regionWords(r: { x: number; y: number; w: number; h: number }): string {
  const ok = [r.x, r.y, r.w, r.h].every((v) => Number.isFinite(v) && v >= 0 && v <= 1) && r.x + r.w <= 1 + 1e-9 && r.y + r.h <= 1 + 1e-9;
  if (!ok) return 'a region that does not lie within the picture (ignore it)';
  const R = Math.round;
  return `the region from ${pct(r.x)} to ${pct(r.x + r.w)} across and ${pct(r.y)} to ${pct(r.y + r.h)} down (x ${R(r.x * 1080)} to ${R((r.x + r.w) * 1080)} px, y ${R(r.y * 1920)} to ${R((r.y + r.h) * 1920)} px of the 1080 x 1920 frame)`;
}

export interface MessageContext {
  input: CreatorInput;
  /** REQ-TECH-75: what happened before, for a new conversation that replaces one that could not be resumed. */
  recap: string | null;
  /** REQ-PROD-67: the marked video and its frames. */
  marked: MarkedVideo | null;
  /** P1: a final rendered before a pause was restored at renders/final.mp4 and the film has not changed since. */
  restoredFinal?: boolean;
  references: { id: string; path: string }[];
  balanceMicroCredits: number | null;
  lowCreditsThresholdMicroCredits: number;
}

/** A picture file as an image block, or null if it cannot be read or is not a picture the model can see. */
function picture(file: string | undefined): ContentBlock | null {
  let buf: Buffer | null = null;
  try { buf = file ? fs.readFileSync(file) : null; } catch { buf = null; }
  const mime = buf ? imageMime(buf) : null;
  return buf && mime ? { type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } } : null;
}

/** A mark's note on one line: the creator's text, its line breaks folded, so it cannot start a line of its own. */
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();

/**
 * The content of the turn's user message. Everything the creator wrote (the idea, answer or notes, each mark's note,
 * the references they cited) is inside ONE <creator_input> block (lib/projects/creator-text.ts), escaped so it cannot
 * close the block or forge a tag; ViralFarm's own lines (what is wanted back, the balance and any LOW CREDITS notice,
 * the resume words) are outside it. The recap is the host's, passed through as given (it fences the creator texts it
 * quotes itself).
 */
export async function userContent(c: MessageContext): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  const text: string[] = [];
  const i = c.input;
  if (c.recap) text.push(`This project's earlier conversation could not be restored; this is a new conversation. What happened before (from ViralFarm's records, not from the creator):\n${c.recap}`);

  const images: ContentBlock[] = [];
  const missing: string[] = [];
  const refPicture = (id: string): ContentBlock | null => picture(c.references.find((r) => r.id === id)?.path);
  /** The creator's own words, gathered into the one block. */
  const theirs: string[] = [];
  const ours: string[] = [];
  if (i.kind === 'idea') theirs.push(i.text);
  else if (i.kind === 'answer') theirs.push(i.text);
  else if (i.kind === 'notes') theirs.push(i.text || '(no text)');

  if (i.kind === 'notes' && i.frameMarks?.length) {
    const order = i.frameMarks.map((m, idx) => ({ m, idx })).sort((a, b) => a.m.seconds - b.m.seconds);
    const lines = order.map(({ m }, n) => `${n + 1}. At ${fmtS(m.seconds)}: ${m.verdict === 'good' ? 'GOOD (keep this)' : 'BAD (change this)'}${m.region ? `, about ${regionWords(m.region)}` : ''}${m.note ? `: "${oneLine(m.note)}"` : ''}${m.referenceId ? ` (with reference picture ${m.referenceId})` : ''}`);
    const which = c.marked ? `the latest video${c.marked.codeVersion !== null ? ` (rendered from code version ${c.marked.codeVersion})` : ''}` : 'the latest video';
    theirs.push(`Marks on frames of ${which}:\n${lines.join('\n')}`);
    let unattached = 0;
    order.forEach(({ m, idx }, n) => {
      const f = c.marked?.frames.find((x) => x.markIndex === idx);
      const img = picture(f?.path);
      if (img) {
        images.push({ type: 'text', text: `Mark ${n + 1}, the frame at ${fmtS(m.seconds)}:` });
        images.push(img);
      } else unattached += 1;
      if (m.referenceId) {
        const ref = refPicture(m.referenceId);
        if (ref) { images.push({ type: 'text', text: `Mark ${n + 1}'s reference picture ${escapeCreatorText(m.referenceId)}:` }); images.push(ref); } else missing.push(m.referenceId);
      }
    });
    if (unattached) ours.push(`(${unattached === order.length ? 'The marked frames' : `${unattached} of the marked frames`} could not be attached.)`);
  }

  const refIds = i.kind === 'idea' || i.kind === 'notes' ? i.referenceIds ?? [] : [];
  if (refIds.length) theirs.push(`Reference pictures: ${refIds.join(', ')}`);
  for (const id of refIds) {
    const ref = refPicture(id);
    if (!ref) { missing.push(id); continue; }
    images.push({ type: 'text', text: `Reference picture ${escapeCreatorText(id)}:` });
    images.push(ref);
  }
  if (missing.length) ours.push(`(Reference picture${missing.length > 1 ? 's' : ''} ${escapeCreatorText(missing.join(', '))} could not be attached.)`);

  if (i.kind === 'resume') {
    text.push(c.recap
      ? 'Carry on with the work from the saved files in the project folder.'
      : 'Credits were added (or the work was interrupted). Go on from where you stopped; your files are as you left them.');
  } else {
    const label = i.kind === 'idea' ? "The creator's idea" : i.kind === 'answer' ? "The creator's answer" : "The creator's notes on the video";
    text.push(`${label}:\n${creatorBlock(theirs.join('\n\n'))}`);
    text.push(i.wants === 'intermediate'
      ? 'The creator wants back: an intermediate result first (a plan, a script or a storyboard to look at), not the video yet. End this turn with show_plan (or ask_creator if you must).'
      : 'The creator wants back: the full video. End this turn with deliver_video (or ask_creator if you cannot go on without an answer).');
  }
  if (c.restoredFinal) ours.push('The final rendered before the pause is in renders/final.mp4 and the film has not changed since: deliver it with deliver_video if it is right; do not render it again.');
  text.push(...ours);

  if (c.balanceMicroCredits !== null) {
    const low = c.balanceMicroCredits < c.lowCreditsThresholdMicroCredits;
    text.push(`Balance: ${formatCredits(Math.round(c.balanceMicroCredits), 0)} credits.${low ? ' LOW CREDITS: the creator is close to running out; keep this turn short.' : ''}`);
  }
  blocks.push({ type: 'text', text: text.join('\n\n') });
  blocks.push(...images);
  return blocks;
}

/** The one prompt sent when the agent stops without asking, showing or delivering. */
export const CHOOSE_PROMPT = 'You stopped without ending the turn. End it now with exactly one tool call: ask_creator, show_plan or deliver_video.';
