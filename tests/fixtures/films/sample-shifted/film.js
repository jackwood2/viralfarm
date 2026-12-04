// Broken on purpose (REQ-TECH-40): the engine's sample film with every shot 0.2 s late against its
// narration (the picture shown at t is the sample's picture at t - 0.2; the first shot still starts at 0).
// It loads the sample from the engine, which a film may do.
import { build as buildSample } from '/engine/films/sample/film.js';

const SHIFT = 0.2;
export async function build(E) {
  const f = await buildSample(E);
  const back = (t) => Math.max(0, t - SHIFT);
  return {
    end: f.end + SHIFT,
    shots: f.shots.map(([t, name, ...kind]) => [t === 0 ? 0 : t + SHIFT, name, ...kind]),
    pose: (t) => f.pose(back(t)),
    letter: f.letter ? (t, L) => f.letter(back(t), L) : undefined,
  };
}
