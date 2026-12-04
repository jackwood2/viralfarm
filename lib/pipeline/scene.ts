// What the scene-code stage must leave in the job's work folder, and the beats the render needs from it.
//
// The agent writes a film against the engine (engine/GUIDE.md): `film.js`, plus `scene.json`, which declares,
// for every beat of the timeline in order, the film's shot that starts it and the things (names given to
// E.markThing) the beat's narration is about:
//   { "beats": [ { "shot": "hook", "subjects": ["you"] }, { "shot": "chase", "subjects": ["you", "the car"] }, ... ] }
// The worker's render needs beats as `{ shot, word }` (worker/README.md): the pipeline derives `word`, the index
// of the beat's first word in the voice's word timings, from the timeline's text, split on white space the same
// way the voice interface splits it (voice.ts, scriptWords). That file is written as `beats.json`; the film may
// read it, the timeline (`timeline.json`) and the word timings (`words.json`) from its own folder.
import { z } from 'zod';
import type { Timeline } from '../agent';
import { scriptWords } from './voice';

export interface SceneBeat {
  shot: string;
  subjects: string[];
}
export interface SceneDeclaration {
  beats: SceneBeat[];
}
export interface RenderBeat {
  shot: string;
  word: number;
}

const sceneSchema = z.object({
  beats: z.array(z.object({ shot: z.string().min(1), subjects: z.array(z.string().min(1)) })).min(1),
});

/** Checks scene.json against the timeline; returns the declaration or the reasons it is unusable. */
export function validateScene(input: unknown, timeline: Timeline): { ok: true; scene: SceneDeclaration } | { ok: false; reasons: string[] } {
  const r = sceneSchema.safeParse(input);
  if (!r.success) return { ok: false, reasons: ['scene.json must be { "beats": [ { "shot": "<shot name>", "subjects": ["<thing name>", ...] }, ... ] }'] };
  const reasons: string[] = [];
  if (r.data.beats.length !== timeline.length) {
    reasons.push(`scene.json declares ${r.data.beats.length} beats; the timeline has ${timeline.length}: one per beat, in order`);
  }
  const shots = r.data.beats.map((b) => b.shot);
  if (new Set(shots).size !== shots.length) reasons.push('each beat must start its own shot: a shot name appears twice in scene.json');
  return reasons.length ? { ok: false, reasons } : { ok: true, scene: r.data };
}

/** The render's beats: each beat's shot and the index of its first word. */
export function renderBeats(scene: SceneDeclaration, timeline: Timeline): RenderBeat[] {
  const words = scriptWords(timeline);
  let index = 0;
  return scene.beats.map((b, k) => {
    const beat = { shot: b.shot, word: index };
    index += words[k].length;
    return beat;
  });
}

/** Each beat's narrated span [from, to) in seconds, from the word timings: first word's start to the next beat's. */
export function beatSpans(beats: RenderBeat[], words: { s: number; e: number }[], end: number): { from: number; to: number }[] {
  return beats.map((b, k) => ({ from: words[b.word].s, to: k + 1 < beats.length ? words[beats[k + 1].word].s : Math.max(end, words[words.length - 1].e) }));
}
