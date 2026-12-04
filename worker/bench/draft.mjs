// Experiment, not part of the pipeline: time per frame at full size and at the draft scale, through the
// worker's own render() (draw + capture, the time-only checks reported apart). Frames `first` .. first+count-1
// of the sample film at 30 fps.
//   node worker/bench/draft.mjs <first> <count> [scale ...]        (default scales: 1 and DRAFT_SCALE)
// In the image: docker run --rm --init --cpus=4 --memory=7g --shm-size=2g [-e TIME_CHECK_MODE=full] viralfarm-worker node worker/bench/draft.mjs 60 15
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { render, config } from '../index.mjs';

const [first = 60, count = 15, ...scales] = process.argv.slice(2).map(Number);
const list = scales.length ? scales : [1, config().DRAFT_SCALE];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-draft-bench-'));
try {
  for (const scale of list) {
    {
      const t0 = Date.now();
      const r = await render({ film: '/engine/films/sample/film.js', first, count, scale, fps: 30, out: path.join(dir, `s${scale}.mp4`) });
      const perSecond = (ms) => +((ms / 1000) / (count / 30)).toFixed(2);
      console.log(JSON.stringify({ scale, mode: r.timeCheckPlan.mode, stride: r.orderCheck?.stride ?? null, draftFrames: r.draftCheck?.frames.length ?? 0, size: `${r.width}x${r.height}`, frames: count, first, drawSecondsPerFrame: +(r.drawMsPerFrame / 1000).toFixed(2),
        drawingSecondsPerRenderedSecond: perSecond(r.drawMsPerFrame * count), checkSecondsPerRenderedSecond: perSecond(r.checkMs), totalSeconds: +((Date.now() - t0) / 1000).toFixed(1), checkedFrames: r.timeCheck.length, renderer: r.renderer }));
    }
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
