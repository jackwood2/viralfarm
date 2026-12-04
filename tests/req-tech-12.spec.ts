// REQ-TECH-12: headless Chrome renders the three.js scene frame by frame and ffmpeg encodes it with the
// voiceover into the final video, built in-house.
// RTM: given a sample three.js scene and a voiceover file, the pipeline produces one valid vertical video file.
// Drawn as a draft (REQ-TECH-39) to keep the suite short; tests/req-tech-31.spec.ts renders it at full size.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { SAMPLE, SAMPLE_BEATS, repoRoot, tempDir, makeTone, probeJson } from './helpers/worker-media';

const tmp = tempDir('tech12');
afterAll(() => tmp.remove());

describe('REQ-TECH-12 the render pipeline', () => {
  it('turns the sample film and a voiceover file into one valid vertical video, from the command line', () => {
    const voice = makeTone(tmp.file('voice.wav'), 6.6);
    const beats = tmp.file('beats.json');
    fs.writeFileSync(beats, JSON.stringify(SAMPLE_BEATS));
    const out = tmp.file('film.mp4');
    const r = spawnSync(process.execPath, ['worker/plan.mjs', '--film', SAMPLE, '--audio', voice, '--out', out, '--draft',
      '--beats', beats, '--words', 'engine/films/sample/words.json', '--concurrency', '2'], { cwd: repoRoot, encoding: 'utf8', timeout: 600_000, env: { ...process.env, MIN_VIDEO_SECONDS: '5' } });   // test value: the sample is 7 s
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).file).toBe(out);

    const j = probeJson(out);
    const v = j.streams.filter((s: any) => s.codec_type === 'video');
    const a = j.streams.filter((s: any) => s.codec_type === 'audio');
    expect(v).toHaveLength(1);
    expect(a).toHaveLength(1);
    expect(v[0].codec_name).toBe('h264');
    expect(a[0].codec_name).toBe('aac');
    expect(v[0].height / v[0].width).toBeCloseTo(16 / 9, 2);       // vertical, 9:16
    expect(Number(j.format.duration)).toBeGreaterThan(6.5);
    // the whole file decodes without a single error
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(dec.status).toBe(0);
    expect(dec.stderr).toBe('');
    // the in-between work is cleaned up
    expect(fs.readdirSync(tmp.dir).sort()).toEqual(['beats.json', 'film.mp4', 'film.mp4.json', 'voice.wav']);
  });
});
