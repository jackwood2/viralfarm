// look_at_frames on real renders: frames of a video at the asked times, as images sized for the model.
//
// The size: LOOK_FRAME, 360 x 640, a third of the final's 1080 x 1920 in each direction (a draft at DRAFT_SCALE 0.5 is
// 540 x 960: also reduced). Every image a tool returns is input the model reads, and the creator pays for it through
// the gateway's charge for the next model call; the cost grows with the picture's pixels. A third keeps the whole
// composition, the hook text and the caption legible (checked by eye on the sample film's frames) at a ninth of the
// pixels of a full frame. How many tokens one such image costs is NOT in an evidence file: measure it (a count_tokens
// call on one frame) before tuning this. JPEG, so a frame is a few tens of kilobytes in the conversation's record.
//
// At most LOOK_MAX_FRAMES frames a request (a setting; lib/runner's tool refuses more, through `maxFrames`). A time
// past the video's last frame is taken at its last frame (the reply says the time shown). Runs ffmpeg on the control
// plane's machine: costs no credits.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { Frame, FrameViewer } from '../runner/tools';
import { readRenderConfig, type Env } from './config';

const run = promisify(execFile);

export const LOOK_FRAME = { width: 360, height: 640 } as const;

export class FfmpegFrameViewer implements FrameViewer {
  readonly maxFrames: number;
  constructor(o: { env?: Env; maxFrames?: number } = {}) {
    this.maxFrames = o.maxFrames ?? readRenderConfig(o.env ?? process.env).lookMaxFrames;
  }

  async frames(r: { videoPath: string; seconds: number[]; signal: AbortSignal }): Promise<{ frames: Frame[]; costMicroCredits: number }> {
    if (!Array.isArray(r.seconds) || r.seconds.length < 1) throw new Error('ask for at least one time');
    if (r.seconds.length > this.maxFrames) throw new Error(`at most ${this.maxFrames} frames a look (LOOK_MAX_FRAMES); ${r.seconds.length} were asked for`);
    if (r.seconds.some((s) => !Number.isFinite(s) || s < 0)) throw new Error('times are seconds from the start, 0 or more');
    const st = fs.lstatSync(r.videoPath);
    if (!st.isFile()) throw new Error('the video is not a file');
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=r_frame_rate,nb_read_packets', '-of', 'json', r.videoPath], { signal: r.signal });
    const s = JSON.parse(String(stdout)).streams?.[0];
    if (!s) throw new Error('the video has no picture');
    const [a, b] = String(s.r_frame_rate).split('/').map(Number);
    const fps = b ? a / b : a, n = Number(s.nb_read_packets);
    if (!(fps > 0) || !(n > 0)) throw new Error('the video has no frames');
    const last = (n - 1) / fps;
    const frames: Frame[] = [];
    for (const want of r.seconds) {
      // the frame shown at `want`: the last whose time is at or before it, as the render draws frame k at k / fps
      const t = Math.min(last, Math.floor(want * fps + 1e-6) / fps);
      // a fast seek to a second before, then an exact one decoded from there (a fast seek alone finds nothing at the very end)
      // (aimed half a frame early: the first frame at or after that point is frame k, whatever the rounding)
      const aim = Math.max(0, t - 0.5 / fps), pre = Math.min(aim, 1);
      const { stdout: jpg } = await run('ffmpeg', ['-v', 'error', '-nostdin', '-ss', (aim - pre).toFixed(4), '-i', r.videoPath, '-ss', pre.toFixed(4), '-frames:v', '1',
        '-vf', `scale=${LOOK_FRAME.width}:${LOOK_FRAME.height}:flags=area`, '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { encoding: 'buffer', maxBuffer: 16 << 20, signal: r.signal });
      const data = jpg as unknown as Buffer;
      if (!data.length || data[0] !== 0xff || data[1] !== 0xd8) throw new Error(`no frame could be taken at ${t.toFixed(2)} s`);
      frames.push({ seconds: Math.round(t * 1000) / 1000, mimeType: 'image/jpeg', data });
    }
    return { frames, costMicroCredits: 0 };
  }
}
