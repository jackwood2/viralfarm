// A child process for tests/req-prod-80.spec.ts: makes one voice with the REAL voice tool on the test database against
// the address it is given (a stand-in that never answers), and prints `CHARGED` once the charge and its attempt are
// written. The parent kills it with SIGKILL while the request is in flight: our process dying mid-request.
// argv[2]: JSON { dbUrl, env, creatorId, projectId, turnId, workspaceDir, text }.
import pg from 'pg';
import { ElevenLabsVoice } from '../../lib/voice';

const cfg = JSON.parse(process.argv[2]) as { dbUrl: string; env: Record<string, string>; creatorId: string; projectId: string; turnId: string; workspaceDir: string; text: string };
const pool = new pg.Pool({ connectionString: cfg.dbUrl, max: 2 });
const tool = new ElevenLabsVoice({ db: pool, env: cfg.env, backoffMs: () => 0 });
const timer = setInterval(async () => {
  const r = await pool.query(`select count(*)::int as n from voice_attempts a join credit_entries e on e.idempotency_key = a.charge_key where a.creator_id = $1`, [cfg.creatorId]).catch(() => null);
  if (r && r.rows[0].n > 0) { process.stdout.write('CHARGED\n'); clearInterval(timer); }
}, 20);
void tool.speak({ projectId: cfg.projectId, creatorId: cfg.creatorId, turnId: cfg.turnId, workspaceDir: cfg.workspaceDir, text: cfg.text, name: 'narration', signal: new AbortController().signal })
  .then((r) => { process.stdout.write(`ENDED ${JSON.stringify(r)}\n`); });
