// A worker in its own process with the REAL runner, for tests/project-agent-e2e.spec.ts: it is killed mid-turn.
// Run with tsx (node --import tsx), in its own process group so the test can kill it together with the Agent SDK's
// CLI process. Its one argument is a JSON object (below). It builds what the parent test builds (its own gateway on
// the parent's scripted upstream, lib/credits on the same database, the real voice tool on the parent's ElevenLabs
// stand-in, the stand-in renderer) and runs one claim. Every gateway log line about a call is printed as
// `LOG <json>`, so the parent can add up what this gateway priced.
import fs from 'node:fs';
import pg from 'pg';
import { CreditsCharger, chargeUpfront, balance } from '../../lib/credits';
import { createGateway } from '../../lib/gateway';
import { LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker } from '../../lib/projects';
import { createSdkRunner, StandInRenderer, StandInViewer } from '../../lib/runner';
import { ScreeningCharger } from '../../lib/screening';
import { ElevenLabsVoice } from '../../lib/voice';
import { standInFrames } from './projects-fakes';

interface ChildConfig {
  dbUrl: string; storeRoot: string; workRoot: string; scratchDir: string; workerId: string;
  upstreamUrl: string; env: Record<string, string>; settings: Record<string, string>; renderUsdMicros: number;
}

const cfg = JSON.parse(process.argv[2]) as ChildConfig;
const pool = new pg.Pool({ connectionString: cfg.dbUrl, max: 6 });
const gw = createGateway({
  upstreamBaseUrl: cfg.upstreamUrl, providerApiKey: 'sk-ant-e2e-test-key',
  charger: new ScreeningCharger(pool, new CreditsCharger(pool, { env: cfg.env }), { env: cfg.env }),
  log: (e) => { if (e.event.startsWith('call.')) process.stdout.write(`LOG ${JSON.stringify(e)}\n`); },
});
async function main(): Promise<void> {
  await gw.listen(0, '127.0.0.1');
  const renderer = new StandInRenderer();
  let renders = 0;
  renderer.charge = async (r) => (await chargeUpfront(pool, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: cfg.renderUsdMicros, idempotencyKey: `renderer:${r.turnId}:child:${++renders}` }, { env: cfg.env })).ok;
  const sessions = new PostgresSessionRecordStore(pool);
  fs.mkdirSync(cfg.scratchDir, { recursive: true });
  const runner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer, voice: new ElevenLabsVoice({ db: pool, env: cfg.env, backoffMs: () => 0 }), viewer: new StandInViewer(), balanceOf: (c) => balance(pool, c) },
    settings: cfg.settings, scratchDir: cfg.scratchDir, baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  const worker = new ProjectWorker({ pool, store: new LocalDirProjectStore(cfg.storeRoot), runner, sessions, workRoot: cfg.workRoot, workerId: cfg.workerId, frames: standInFrames, env: cfg.env });
  process.stdout.write('STARTED\n');
  const r = await worker.runOnce();
  process.stdout.write(`DONE ${JSON.stringify(r)}\n`);
}
void main();
