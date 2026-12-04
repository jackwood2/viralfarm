// The creator's input as the user message of a turn (REQ-PROD-65, 67): the idea, an answer, notes with every frame
// mark in words and the marked frames attached, or the word to go on; references attached as images. The text is sent
// as the client composed it (`client_composed`), so a creator's "/compact" is words, not a command.
import fs from 'node:fs';
import { formatCredits } from '../credits/money';
import type { CreatorInput } from './contract';
import { VIDEO_NAMES, type FrameViewer } from './tools';
import { existingFile } from './workspace';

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

/** A region in words. Values all within 0..1 are read as fractions of the frame, otherwise as pixels of 1080 x 1920. */
export function regionWords(r: { x: number; y: number; w: number; h: number }): string {
  const frac = [r.x, r.y, r.w, r.h].every((v) => v >= 0 && v <= 1);
  const px = frac ? { x: r.x * 1080, y: r.y * 1920, w: r.w * 1080, h: r.h * 1920 } : r;
  const R = Math.round;
  return `the region x ${R(px.x)} to ${R(px.x + px.w)} px, y ${R(px.y)} to ${R(px.y + px.h)} px of the 1080 x 1920 frame`;
}

export interface MessageContext {
  input: CreatorInput;
  references: { id: string; path: string }[];
  workspaceDir: string;
  viewer: FrameViewer;
  signal: AbortSignal;
  balanceMicroCredits: number | null;
  lowCreditsThresholdMicroCredits: number;
}

/** The content of the turn's user message. */
export async function userContent(c: MessageContext): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  const text: string[] = [];
  const i = c.input;
  if (i.kind === 'idea') text.push(`The creator's idea:\n${i.text}`);
  else if (i.kind === 'answer') text.push(`The creator's answer:\n${i.text}`);
  else if (i.kind === 'notes') text.push(`The creator's notes on the video:\n${i.text || '(no text)'}`);
  else text.push('Credits were added (or the work was interrupted). Go on from where you stopped; your files are as you left them.');

  const images: ContentBlock[] = [];
  if (i.kind === 'notes' && i.frameMarks?.length) {
    const video = existingFile(c.workspaceDir, VIDEO_NAMES.final) ?? existingFile(c.workspaceDir, VIDEO_NAMES.draft);
    const which = video?.endsWith(VIDEO_NAMES.final) ? 'final' : 'draft';
    const marks = [...i.frameMarks].sort((a, b) => a.seconds - b.seconds);
    const lines = marks.map((m, n) => `${n + 1}. At ${fmtS(m.seconds)}: ${m.verdict === 'good' ? 'GOOD (keep this)' : 'BAD (change this)'}${m.region ? `, about ${regionWords(m.region)}` : ''}${m.note ? `: "${m.note}"` : ''}`);
    text.push(`Marks on frames of the ${video ? which : 'video'}:\n${lines.join('\n')}`);
    if (video) {
      try {
        const r = await c.viewer.frames({ videoPath: video, seconds: marks.map((m) => m.seconds), signal: c.signal });
        r.frames.forEach((f, n) => {
          images.push({ type: 'text', text: `Mark ${n + 1}, the frame at ${fmtS(f.seconds)}:` });
          images.push({ type: 'image', source: { type: 'base64', media_type: f.mimeType, data: f.data.toString('base64') } });
        });
      } catch (e) {
        text.push(`(The marked frames could not be attached: ${(e as Error)?.message?.slice(0, 200)}. Use look_at_frames.)`);
      }
    } else text.push('(There is no video in the project folder to take the marked frames from.)');
  }

  const refIds = i.kind === 'idea' || i.kind === 'notes' ? i.referenceIds ?? [] : [];
  if (refIds.length) {
    const missing: string[] = [];
    for (const id of refIds) {
      const ref = c.references.find((r) => r.id === id);
      let buf: Buffer | null = null;
      try { buf = ref ? fs.readFileSync(ref.path) : null; } catch { buf = null; }
      const mime = buf ? imageMime(buf) : null;
      if (!buf || !mime) { missing.push(id); continue; }
      images.push({ type: 'text', text: `Reference picture ${id}:` });
      images.push({ type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } });
    }
    if (missing.length) text.push(`(Reference picture${missing.length > 1 ? 's' : ''} ${missing.join(', ')} could not be attached.)`);
  }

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
