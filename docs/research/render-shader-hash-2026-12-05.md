# The buildings' window hash on the card and in software (2026-12-05)

Fix round 6, F5 of `docs/verification/sandbox-gpu-2026-12-04.md`. engine/src/city.js chose lit windows with
`fract(sin(x) * 43758.5453)`; the result depends on each renderer's `sin` precision, and the card and SwiftShader lit
different windows in every frame. It now uses an integer hash (GLSL ES 3.00 `uint`, lowbias32) of whole-number inputs
(the building's position in sixteenths of a metre, a window's cell number), exact on every renderer.

Method: the whole 7-second sample rendered with `worker/render.mjs --keep-frames` in job containers started by lib/host,
from images built from this tree: `viralfarm-worker:gpu-fix6` with the card (RTX 2060, driver 595.84, ANGLE on GL/EGL)
and `viralfarm-worker:fix6` (SwiftShader). Draft 0.5 scale, 15 fps, 105 frames; final full size, 30 fps, 210 frames.
Every frame compared with the worker's own `draftDifference` (54 x 96 colour blocks: whole-frame mean, largest 3 x 3
local mean; limits at draft scale DRAFT_MATCH_MAX 3, DRAFT_MATCH_LOCAL_MAX 30, unchanged). Draft frame n is compared
with final frame 2n. Scripts: `tmp/fix6-f5.mts`, `tmp/fix6-f5cmp.mjs` (git-ignored scratch).

| Pair | Frames | Worst mean | Worst local | Over the limits | Before (Verifier, sin hash) |
|---|---|---|---|---|---|
| GPU draft vs GPU final | 105 | 1.81 (f27) | 17.00 (f44) | 0 | 1.83 / 16.25, 0 |
| SW draft vs GPU draft | 105 | 0.65 (f61) | 23.04 (f61) | 0 | 18.56 / 216.84, all 105 |
| SW draft vs GPU final | 105 | 1.83 (f27) | 22.84 (f61) | 0 | 18.81 / 216.92, all 105 |
| SW draft vs SW final | 105 | 1.80 (f27) | 22.62 (f61) | 0 | not measured |
| SW final vs GPU final | 210 | 0.63 (f122) | 18.71 (f122) | 0 | not measured |

No PNG is byte-identical across renderers: what remains differs in edges (lettering, fine textures), within the limits.
The largest local difference across renderers (23.04 of 30) is closer to the limit than draft against final on one
renderer (17.00): a film with more fine detail could cross it. That is why a final is still tied to its draft's render
mode (lib/render refuses a final whose draft was drawn in another mode) and a renderer difference is named in a report.
