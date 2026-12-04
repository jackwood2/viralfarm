// REQ-TECH-74: the agent cannot write to storage. When it stops, and at each save, the control plane copies
// out the video's code, within limits on size and number of files, and stores it as a new version; a video
// file comes only from ViralFarm's own render tool and replaces the one stored before; everything else in
// the container is discarded with it.
// RTM: a video file, an oversized file and a stray file the agent leaves in its container are not stored; the
// code is stored as a new version; a render replaces the stored video.
//
// The agent is the ScriptedRunner stand-in, given a workspace folder and no ProjectStore. "Only from the
// render tool" is enforced through the contract: the one file the outcome names is stored only if it is an
// mp4 inside the workspace, not among the code, and hashes to a video the render tool reported (onToolOutput)
// in this turn; any other video anywhere in the workspace is never stored. Voice files are kept only if the
// voice tool reported their bytes (or they were restored from the last version).
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, projectState } from '../lib/projects';
import { projectWorld, creatorWithCredits, fakeMp4, PROJECT_ENV, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('tech74')));
afterAll(async () => w?.drop());

const MAX_FILE = Number(PROJECT_ENV.CODE_MAX_FILE_BYTES);

async function setup() {
  const { creatorId } = await creatorWithCredits(w.t.pool, 100);
  const { projectId } = await createProject(w.t.pool, { creatorId });
  return { creatorId, projectId, worker: w.worker() };
}
const versions = async (projectId: string) =>
  (await w.t.pool.query(`select version, label, manifest from project_code_versions where project_id = $1 order by version`, [projectId])).rows;

describe('REQ-TECH-74 the control plane decides what is stored', () => {
  it('a video among the code, an oversized file, a binary, a link and a stray file are not stored; the code is a new version', async () => {
    const { creatorId, projectId, worker } = await setup();
    let ws = '';
    w.runner.then((c) => {
      ws = c.input.workspaceDir;
      c.write('film/film.js', 'the film');
      c.write('film/lib/util.js', 'helpers');
      c.write('film/sneaky.mp4', fakeMp4('agent made this'));
      c.write('film/huge.js', 'x'.repeat(MAX_FILE + 1));
      c.write('film/blob.json', Buffer.from([0x7b, 0x00, 0xff, 0x7d]));
      fs.symlinkSync('/etc/passwd', path.join(ws, 'film', 'passwd.js'));
      c.write('notes.txt', 'stray');
      c.write('tmp/cache.bin', Buffer.alloc(100, 1));
      c.write('stray.mp4', fakeMp4('stray'));
      return { kind: 'question', text: 'ok?' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'question' });

    const v = await versions(projectId);
    expect(v).toHaveLength(1);
    expect(v[0].manifest.map((f: { path: string }) => f.path).sort()).toEqual(['film.js', 'lib/util.js']);
    expect((await w.store.list(`projects/${projectId}`)).map((k) => k.split('/')[2])).toEqual(['code', 'code']);
    expect(fs.existsSync(ws)).toBe(false); // the workspace is discarded with everything else in it
  });

  it('a version over the limits on number of files or total size is not stored at all; the last good one stands', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(
      async (c) => { c.write('film/film.js', 'good'); await c.save('first'); return { kind: 'question', text: 'q' }; },
      (c) => {
        for (let i = 0; i < Number(PROJECT_ENV.CODE_MAX_FILES) + 1; i++) c.write(`film/f${i}.js`, `${i}`);
        return { kind: 'question', text: 'q' };
      },
      (c) => {
        for (const f of fs.readdirSync(path.join(c.input.workspaceDir, 'film'))) fs.rmSync(path.join(c.input.workspaceDir, 'film', f));
        for (let i = 0; i < 6; i++) c.write(`film/big${i}.js`, 'y'.repeat(MAX_FILE - 10));
        return { kind: 'question', text: 'q' };
      },
    );
    for (const text of ['a', 'b', 'c']) {
      await w.send(projectId, creatorId, { kind: text === 'a' ? 'idea' : 'notes', text, wants: 'video' });
      await worker.runOnce();
    }
    const v = await versions(projectId);
    expect(v.map((x) => x.label)).toEqual(['first']);
    expect(w.runner.seen.at(-1)!.files['film/film.js']).toBe('good');
  });

  it('each save point the runner reports stores a new version when the code changed, and none when it did not', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(async (c) => {
      c.write('film/film.js', 'a'); await c.save('scene 1');
      await c.save('nothing changed');
      c.write('film/film.js', 'b'); await c.save('scene 2');
      return { kind: 'intermediate', title: 't', markdown: 'm' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'intermediate' });
    await worker.runOnce();
    expect((await versions(projectId)).map((x) => x.label)).toEqual(['scene 1', 'scene 2']);
    const t = (await w.t.pool.query(`select save_points from project_turns where project_id = $1`, [projectId])).rows[0];
    expect(t.save_points).toBe(4); // three from the runner, one at the stop
  });

  it('a render replaces the stored video: the earlier file is removed from storage', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(
      async (c) => { c.write('film/film.js', '1'); await c.render('renders/a.mp4', fakeMp4('first render')); return { kind: 'video', mp4Path: 'renders/a.mp4', summary: '1' }; },
      async (c) => { c.write('film/film.js', '2'); await c.render('renders/b.mp4', fakeMp4('second render')); return { kind: 'video', mp4Path: path.join(c.input.workspaceDir, 'renders/b.mp4'), summary: '2' }; },
    );
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await worker.runOnce();
    const first = (await projectState(w.t.pool, { projectId, creatorId })).latestVideo!;
    expect(await w.store.has(first.storageKey)).toBe(true);
    await w.send(projectId, creatorId, { kind: 'notes', text: 'y', wants: 'video' });
    await worker.runOnce();
    const second = (await projectState(w.t.pool, { projectId, creatorId })).latestVideo!;
    expect(second.fileId).not.toBe(first.fileId);
    expect(await w.store.has(first.storageKey)).toBe(false);
    expect((await w.store.get(second.storageKey)).includes('second render')).toBe(true);
    expect(await w.store.list(`projects/${projectId}/video`)).toEqual([second.storageKey]);
  });

  it('a video outcome naming a file outside the workspace, a link, a non-mp4, a file among the code, or one too large is not stored', async () => {
    const outside = path.join(w.root, 'outside.mp4');
    fs.writeFileSync(outside, fakeMp4('outside'));
    const cases: [string, (ws: string, write: (r: string, c: string | Buffer) => void) => string][] = [
      ['outside', () => outside],
      ['climbing out', () => '../../../outside.mp4'],
      ['a link', (ws) => { fs.symlinkSync(outside, path.join(ws, 'l.mp4')); return 'l.mp4'; }],
      ['not an mp4', (_ws, write) => { write('r/x.mp4', 'just text'); return 'r/x.mp4'; }],
      ['among the code', (_ws, write) => { write('film/x.mp4', fakeMp4('code')); return 'film/x.mp4'; }],
      ['too large', (_ws, write) => { write('r/big.mp4', fakeMp4('big', Number(PROJECT_ENV.VIDEO_MAX_BYTES) + 1)); return 'r/big.mp4'; }],
      ['missing', () => 'nope.mp4'],
      ['not reported by the render tool', (_ws, write) => { write('renders/final.mp4', fakeMp4('agent wrote this')); return 'renders/final.mp4'; }],
    ];
    for (const [name, make] of cases) {
      const { creatorId, projectId, worker } = await setup();
      w.runner.then((c) => {
        c.write('film/film.js', name);
        return { kind: 'video', mp4Path: make(c.input.workspaceDir, c.write), summary: name };
      });
      await w.send(projectId, creatorId, { kind: 'idea', text: name, wants: 'video' });
      expect(await worker.runOnce(), name).toMatchObject({ outcome: 'failed' });
      const s = await projectState(w.t.pool, { projectId, creatorId });
      expect(s.latestVideo, name).toBeNull();
      expect(s.status, name).toBe('failed');
      expect(s.latestCodeVersion, name).toBe(1); // the code was still saved
      expect(await w.store.list(`projects/${projectId}/video`), name).toEqual([]);
      const t = (await w.t.pool.query(`select ours, internal_reason from project_turns where project_id = $1`, [projectId])).rows[0];
      expect(t.ours, name).toBe(true);
    }
  });

  it('a video the render tool reported but then changed in the workspace is not stored', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(async (c) => {
      c.write('film/film.js', 'x');
      await c.render('renders/final.mp4', fakeMp4('rendered'));
      c.write('renders/final.mp4', fakeMp4('swapped by the agent'));
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 's' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'failed' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).latestVideo).toBeNull();
    const t = (await w.t.pool.query(`select ours, internal_reason from project_turns where project_id = $1`, [projectId])).rows[0];
    expect(t.ours).toBe(true);
    expect(t.internal_reason).toMatch(/not one the render tool reported/);
  });

  it('voice files are kept only if the voice tool made them; voice restored from the last version stays kept', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(
      async (c) => {
        c.write('film/film.js', 'x');
        await c.voice('voice/narration.wav', Buffer.from('RIFF real take'));
        await c.voice('voice/narration.words.json', JSON.stringify([{ w: 'hi', s: 0, e: 0.3 }]), 'voice_words');
        c.write('voice/slipped.wav', Buffer.from('RIFF agent made this'));
        c.write('voice/fake.words.json', '[]');
        return { kind: 'question', text: 'q' };
      },
      (c) => { c.write('film/film.js', 'y'); return { kind: 'question', text: 'q' }; },
    );
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await worker.runOnce();
    await w.send(projectId, creatorId, { kind: 'answer', text: 'a', wants: 'video' });
    await worker.runOnce();
    const v = await versions(projectId);
    const voiceOf = (m: { path: string; role: string }[]) => m.filter((f) => f.role === 'voice').map((f) => f.path).sort();
    expect(voiceOf(v[0].manifest)).toEqual(['narration.wav', 'narration.words.json']);
    expect(voiceOf(v[1].manifest)).toEqual(['narration.wav', 'narration.words.json']); // restored, so still the tool's
  });

  it('the runner is never given storage: only a workspace path, its references and the turn\'s ids', async () => {
    const { creatorId, projectId, worker } = await setup();
    w.runner.then(() => ({ kind: 'question', text: 'q' }));
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await worker.runOnce();
    const given = w.runner.seen.at(-1)!.input;
    expect(Object.keys(given).sort()).toEqual(['creatorId', 'input', 'marked', 'projectId', 'recap', 'references', 'restoredFinal', 'sessionId', 'signal', 'turnId', 'workspaceDir']);
    expect(given.workspaceDir.startsWith(w.store.root)).toBe(false);
  });
});
