// Chaos finding 5: nobody was told when the web server died, when every worker was down, when the model provider
// failed or was slow, when the scheduler restarted, or when a machine's clock jumped. Each program now beats
// (lib/ops/heartbeat.ts) and the scheduler's watch_programs task (lib/ops/watch.ts) raises: program_died, program_down,
// clock_skew, queue_stalled, model_provider_failing, model_provider_slow; and the first beat after the database came back
// raises database_unreachable once.
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { noteConnectionFailure, takeConnectionFailures } from '../lib/db';
import { loadWatchConfig, startHeartbeat, watchPrograms, watchTasks, WATCH_DEFAULTS, type WatchConfig } from '../lib/ops';
import { createProject, LocalDirProjectStore, sendInput } from '../lib/projects';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, PROJECT_ENV, StandInScreener, tempDir } from './helpers/projects-fakes';
import path from 'node:path';

let t: LedgerTestDb;
beforeAll(async () => { t = await createLedgerTestDb('vf_watch_programs', { poolSize: 10 }); }, 60_000);
afterAll(async () => { await t?.drop(); });
beforeEach(async () => {
  await t.pool.query(`delete from program_heartbeats`);
  takeConnectionFailures();
});

const cfg = (o: Partial<WatchConfig> = {}): WatchConfig => ({ ...WATCH_DEFAULTS, staleSeconds: 2, expected: { worker: 1, web: 1, scheduler: 1 }, ...o });
const alerts = async (kind: string) => (await t.pool.query(`select detail from alerts where kind = $1 order by id`, [kind])).rows.map((r) => r.detail);
async function since(kind: string, mark: number) { return (await t.pool.query(`select detail from alerts where kind = $1 and id > $2 order by id`, [kind, mark])).rows.map((r) => r.detail); }
async function mark(): Promise<number> { return Number((await t.pool.query(`select coalesce(max(id), 0) as m from alerts`)).rows[0].m); }
const beatRow = (program: string, instance: string, o: { ageSeconds?: number; skewMs?: number; stopped?: boolean; doing?: unknown } = {}) =>
  t.pool.query(
    `insert into program_heartbeats (program, instance, started_at, beat_at, clock_skew_ms, doing, stopped_at)
     values ($1, $2, now() - interval '1 hour', now() - make_interval(secs => $3), $4, $5::jsonb, case when $6 then now() else null end)`,
    [program, instance, o.ageSeconds ?? 0, o.skewMs ?? 0, JSON.stringify(o.doing ?? {}), o.stopped ?? false],
  );
void alerts;

describe('heartbeats and the watch over them', () => {
  it('the settings: defaults (placeholders) and EXPECTED_PROGRAMS', () => {
    expect(loadWatchConfig({})).toEqual(WATCH_DEFAULTS);
    expect(loadWatchConfig({ EXPECTED_PROGRAMS: 'web:2, worker:3,scheduler:1' }).expected).toEqual({ web: 2, worker: 3, scheduler: 1 });
    expect(() => loadWatchConfig({ EXPECTED_PROGRAMS: 'web' })).toThrow(/EXPECTED_PROGRAMS/);
    expect(() => loadWatchConfig({ HEARTBEAT_STALE_SECONDS: '0' })).toThrow(/HEARTBEAT_STALE_SECONDS/);
  });

  it('a program beats, says what it is doing and how far its clock is off; a normal stop marks it stopped', async () => {
    const hb = startHeartbeat(t.pool, { program: 'worker', everyMs: 60_000, doing: () => ({ turns: 3 }), now: () => Date.now() + 3_600_000 });
    expect(await hb.beat()).toBe(true);
    const r = (await t.pool.query(`select doing, clock_skew_ms, stopped_at from program_heartbeats where instance = $1`, [hb.instance])).rows[0];
    expect(r.doing).toEqual({ turns: 3 });
    expect(Math.abs(Number(r.clock_skew_ms) - 3_600_000)).toBeLessThan(5_000);
    expect(r.stopped_at).toBeNull();
    await hb.stop(true);
    expect((await t.pool.query(`select stopped_at from program_heartbeats where instance = $1`, [hb.instance])).rows[0].stopped_at).not.toBeNull();
  });

  it('program_died once per instance that stopped beating without a normal stop (a killed web server restarted at once is still told); none for a normal stop; program_down when fewer beat than expected', async () => {
    const m = await mark();
    await beatRow('web', 'web-old', { ageSeconds: 30 });          // killed
    await beatRow('web', 'web-new');                                // its replacement
    await beatRow('scheduler', 'sch');
    await beatRow('worker', 'w-stopped', { ageSeconds: 30, stopped: true }); // a deploy's normal stop
    const state = { upSince: Date.now() - 60_000 };
    await watchPrograms(t.pool, cfg(), state);
    await watchPrograms(t.pool, cfg(), state);
    const died = await since('program_died', m);
    expect(died.map((d) => d.instance)).toEqual(['web-old']);
    const down = await since('program_down', m);
    expect(down).toHaveLength(1); // no worker beating: told once, not again at the next look
    expect(down[0]).toMatchObject({ program: 'worker', expected: 1, beating: 0 });
  });

  it('death and absence are not judged until the watch has reached the database for a stale period (after an outage, every beat is old)', async () => {
    const m = await mark();
    await beatRow('worker', 'w1', { ageSeconds: 30 });
    const state = { upSince: null as number | null };
    await watchPrograms(t.pool, cfg(), state);
    expect(await since('program_died', m)).toEqual([]);
    expect(await since('program_down', m)).toEqual([]);
  });

  it('clock_skew for an instance far from the database\'s clock', async () => {
    const m = await mark();
    await beatRow('worker', 'skewed', { skewMs: 2 * 3600_000 });
    await beatRow('worker', 'fine', { skewMs: 200 });
    await watchPrograms(t.pool, cfg({ expected: {} }), { upSince: null });
    expect((await since('clock_skew', m)).map((d) => d.instance)).toEqual(['skewed']);
  });

  it('model_provider_failing and model_provider_slow from what the workers\' billing proxies saw', async () => {
    const m = await mark();
    await beatRow('worker', 'a', { doing: { model: { windowMs: 60_000, requests: 4, failed: 3, slow: 0 } } });
    await beatRow('worker', 'b', { doing: { model: { windowMs: 60_000, requests: 2, failed: 1, slow: 0 } } });
    await watchPrograms(t.pool, cfg({ expected: {} }), { upSince: null });
    expect(await since('model_provider_failing', m)).toEqual([expect.objectContaining({ requests: 6, failed: 4 })]);
    expect(await since('model_provider_slow', m)).toEqual([]);
    await t.pool.query(`delete from program_heartbeats`);
    await beatRow('worker', 'c', { doing: { model: { windowMs: 60_000, requests: 3, failed: 0, slow: 2 } } });
    await watchPrograms(t.pool, cfg({ expected: {} }), { upSince: null });
    expect(await since('model_provider_slow', m)).toHaveLength(1);
  });

  it('queue_stalled: work waiting longer than QUEUE_STALL_SECONDS and no worker took any for as long', async () => {
    const env = { ...PROJECT_ENV };
    const dir = tempDir('vf-watch');
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new LocalDirProjectStore(path.join(dir, 'store'));
    const { creatorId } = await creatorWithCredits(t.pool, 5);
    const { projectId } = await createProject(t.pool, { creatorId });
    await sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
    const m = await mark();
    await watchPrograms(t.pool, cfg({ expected: {}, queueStallSeconds: 10 }), { upSince: null });
    expect(await since('queue_stalled', m)).toEqual([]); // not yet waited long enough
    await t.pool.query(`update projects set queued_at = now() - interval '5 minutes' where id = $1`, [projectId]);
    await watchPrograms(t.pool, cfg({ expected: {}, queueStallSeconds: 10 }), { upSince: null });
    expect(await since('queue_stalled', m)).toEqual([expect.objectContaining({ waiting: 1 })]);
  });

  it('database_unreachable: the first beat after connections failed tells the team once (two or more failures; one closed idle connection is not an outage)', async () => {
    const m = await mark();
    const hb = startHeartbeat(t.pool, { program: 'worker', everyMs: 60_000 });
    await hb.beat();
    noteConnectionFailure();
    await hb.beat();
    expect(await since('database_unreachable', m)).toEqual([]);
    noteConnectionFailure(); noteConnectionFailure(); noteConnectionFailure();
    await hb.beat();
    noteConnectionFailure(); noteConnectionFailure();
    await hb.beat(); // a second outage within 2 minutes: not told again
    expect(await since('database_unreachable', m)).toEqual([expect.objectContaining({ program: 'worker', failures: 3 })]);
    await hb.stop(true);
  });

  it('the scheduler task: watch_programs', () => {
    const tasks = watchTasks(t.pool, cfg());
    expect(tasks.map((x) => [x.name, x.intervalSeconds])).toEqual([['watch_programs', 5]]);
  });
});
