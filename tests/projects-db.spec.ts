// lib/projects' tables (supabase/migrations/20261204070000_projects.sql): grants, row-level security and the
// guards in the database, under plain Postgres and under both of Supabase's default-privilege set-ups
// (tests/sql/supabase-default-privileges-*.sql). Also REQ-TECH-77 for a project: every entry a project's work
// makes names the project, and the project's report has each kind.
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { projectReport } from '../lib/credits';
import { createProject, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, sendInput } from '../lib/projects';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, fakeMp4, PROJECT_ENV, ScriptedRunner, StandInScreener, standInFrames, tempDir } from './helpers/projects-fakes';

const SETUPS = ['plain', 'legacy', 'current'] as const;
const dbs = {} as Record<(typeof SETUPS)[number], LedgerTestDb>;
beforeAll(async () => {
  for (const s of SETUPS) dbs[s] = await createLedgerTestDb(`projdb${s}`, s === 'plain' ? {} : { supabaseDefaults: s });
});
afterAll(async () => {
  for (const s of SETUPS) await dbs[s]?.drop();
});

const TABLES = ['projects', 'project_inputs', 'project_turns', 'project_code_versions', 'project_files', 'project_sessions', 'project_session_entries'];
const APPEND_ONLY = ['project_code_versions', 'project_session_entries'];
/**
 * REQ-PROD-78 (supabase/migrations/20261205110000_project_deletion.sql): service_role may DELETE these three, and the
 * triggers refuse every delete but the removal of a project marked deleted, named in the transaction
 * (tests/req-prod-78.spec.ts proves the triggers).
 */
const REMOVABLE = ['project_code_versions', 'project_sessions', 'project_session_entries'];

async function as<T>(db: LedgerTestDb, role: string, userId: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('begin');
    if (userId) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await c.query(`set local role ${role}`);
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

/** A project that has been through one turn with a video, worked as service_role (the grants suffice). */
async function workedProject(db: LedgerTestDb) {
  const { creatorId, userId } = await creatorWithCredits(db.pool, 100);
  const sr = new pg.Pool({ connectionString: db.url, options: '-c role=service_role', max: 6 });
  sr.on('error', () => {});
  const root = tempDir('db');
  try {
    const store = new LocalDirProjectStore(`${root}/store`);
    const sessions = new PostgresSessionRecordStore(sr);
    const runner = new ScriptedRunner(sr, sessions).then(async (c) => {
      c.write('film/film.js', 'f');
      await c.modelCall(4_000);
      await c.save('s');
      await c.render('o.mp4', fakeMp4('v'));
      return { kind: 'video', mp4Path: 'o.mp4', summary: 's' };
    });
    const { projectId } = await createProject(sr, { creatorId });
    await sendInput({ db: sr, store, screener: new StandInScreener(sr), env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
    const worker = new ProjectWorker({ pool: sr, store, runner, sessions, workRoot: `${root}/work`, workerId: 'sr', frames: standInFrames, env: PROJECT_ENV });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'video' });
    return { creatorId, userId, projectId };
  } finally {
    await sr.end();
  }
}

describe('lib/projects tables: grants and row-level security', () => {
  for (const setup of SETUPS) {
    it(`[${setup}] functions are private: none SECURITY DEFINER, none executable or usable by an API role`, async () => {
      const db = dbs[setup];
      const { rows } = await db.pool.query(
        `select p.proname, p.prosecdef,
                has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                  or has_function_privilege('service_role', p.oid, 'EXECUTE') as exec
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'projects_private' order by 1`,
      );
      expect(rows.map((r) => r.proname)).toEqual([
        // the three marked * since 20261205110000_project_deletion.sql (REQ-PROD-78)
        'delete_only_when_removing' /* * */, 'project_code_versions_guard_insert', 'project_commands_guard' /* * */, 'project_files_guard_update',
        'project_inputs_guard_update', 'project_sessions_guard_update', 'project_turns_guard', 'projects_deletion_guard' /* * */,
        'projects_guard_update', 'refuse_change',
      ]);
      expect(rows.filter((r) => r.prosecdef || r.exec)).toEqual([]);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const u = await db.pool.query(`select has_schema_privilege($1, 'projects_private', 'USAGE') as u, has_schema_privilege($1, 'projects_private', 'CREATE') as c`, [role]);
        expect(u.rows[0], role).toEqual({ u: false, c: false });
        for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
          const s = await db.pool.query(`select has_sequence_privilege($1, 'public.project_session_entries_seq_seq', $2) as ok`, [role, priv]);
          expect(s.rows[0].ok, `${role} ${priv}`).toBe(false);
        }
      }
    });

    it(`[${setup}] service_role holds no DELETE (but on the three a deleted project's removal empties), TRUNCATE, REFERENCES or TRIGGER, and no UPDATE on the append-only tables; RLS is on`, async () => {
      const db = dbs[setup];
      const extra: string[] = [];
      for (const table of TABLES) {
        for (const priv of [...(REMOVABLE.includes(table) ? [] : ['DELETE']), 'TRUNCATE', 'REFERENCES', 'TRIGGER', ...(APPEND_ONLY.includes(table) ? ['UPDATE'] : [])]) {
          const { rows } = await db.pool.query(`select has_table_privilege('service_role', $1, $2) as ok`, [`public.${table}`, priv]);
          if (rows[0].ok) extra.push(`${table}:${priv}`);
        }
        for (const role of ['anon', 'authenticated']) {
          for (const priv of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
            const { rows } = await db.pool.query(`select has_table_privilege($1, $2, $3) as ok`, [role, `public.${table}`, priv]);
            if (rows[0].ok) extra.push(`${role}:${table}:${priv}`);
          }
        }
        const rls = await db.pool.query(`select relrowsecurity from pg_class where oid = $1::regclass`, [`public.${table}`]);
        expect(rls.rows[0].relrowsecurity, table).toBe(true);
      }
      expect(extra).toEqual([]);
    });

    it(`[${setup}] the library works as service_role; a creator reads their own project and never a cost or the record`, async () => {
      const db = dbs[setup];
      const A = await workedProject(db);
      const B = await creatorWithCredits(db.pool, 1);
      await createProject(db.pool, { creatorId: B.creatorId });

      const seen = await as(db, 'authenticated', A.userId, async (c) => ({
        projects: (await c.query(`select id, status from projects`)).rows,
        turns: (await c.query(`select outcome, outcome_detail from project_turns`)).rows,
        files: (await c.query(`select kind from project_files where deleted_at is null order by kind`)).rows.map((r) => r.kind),
        versions: (await c.query(`select version from project_code_versions`)).rows,
      }));
      expect(seen.projects).toEqual([{ id: A.projectId, status: 'awaiting_input' }]);
      expect(seen.turns).toEqual([{ outcome: 'video', outcome_detail: { summary: 's' } }]);
      expect(seen.files).toEqual(['code_blob', 'video']);
      expect(seen.versions).toEqual([{ version: 1 }]);

      for (const sql of [
        'select cost_usd_micros from project_turns',
        'select internal_reason from project_turns',
        'select credit_mark from project_turns',
        'select lease_token from projects',
        'select entry from project_session_entries',
        'select * from project_sessions',
        `update projects set status = 'queued'`,
        `insert into project_inputs (project_id, creator_id, kind, payload, screening) values ('${A.projectId}', '${A.creatorId}', 'resume', '{}', 'not_needed')`,
        'delete from project_files',
      ]) {
        await expect(as(db, 'authenticated', A.userId, (c) => c.query(sql)), sql).rejects.toMatchObject({ code: '42501' });
      }
      const other = await as(db, 'authenticated', B.userId, (c) => c.query(`select id from projects where id = $1`, [A.projectId]));
      expect(other.rows).toEqual([]);
    });
  }
});

describe('lib/projects tables: guards for every writer, the owner included', () => {
  it('a closed turn does not change; a turn\'s identity is fixed; nothing is deleted or truncated', async () => {
    const db = dbs.plain;
    const A = await workedProject(db);
    await expect(db.pool.query(`update project_turns set outcome = 'failed', ours = true where project_id = $1`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
    for (const t of ['projects', 'project_inputs', 'project_turns', 'project_code_versions', 'project_files', 'project_sessions', 'project_session_entries']) {
      await expect(db.pool.query(`delete from ${t}`), t).rejects.toMatchObject({ code: '42501' });
      await expect(db.pool.query(`truncate ${t} cascade`), t).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('an input does not change once written, except to become delivered', async () => {
    const db = dbs.plain;
    const A = await workedProject(db);
    await expect(db.pool.query(`update project_inputs set payload = '{"kind":"idea","text":"forged"}' where project_id = $1`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
    await expect(db.pool.query(`update project_inputs set delivered = false where project_id = $1`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
  });

  it('code versions are numbered 1, 2, 3 with no gap and never changed; a stored file is only ever marked deleted, then purged', async () => {
    const db = dbs.plain;
    const A = await workedProject(db);
    await expect(db.pool.query(`insert into project_code_versions (project_id, version, manifest, file_count, total_bytes) values ($1, 3, '[]', 0, 0)`, [A.projectId])).rejects.toMatchObject({ code: '23514' });
    await db.pool.query(`insert into project_code_versions (project_id, version, manifest, file_count, total_bytes) values ($1, 2, '[]', 0, 0)`, [A.projectId]);
    await expect(db.pool.query(`update project_code_versions set label = 'x' where project_id = $1`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
    await expect(db.pool.query(`update project_files set bytes = 1 where project_id = $1 and kind = 'video'`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
    // A blob is never marked deleted (but in a deleted project's removal): since 20261205110000_project_deletion.sql the
    // guard trigger refuses it (42501), where the check used to (23514).
    await expect(db.pool.query(`update project_files set deleted_at = now() where project_id = $1 and kind = 'code_blob'`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
    await db.pool.query(`update project_files set deleted_at = now() where project_id = $1 and kind = 'video'`, [A.projectId]);
    await expect(db.pool.query(`update project_files set deleted_at = null where project_id = $1 and kind = 'video'`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
  });

  it('a project\'s owner and fence are fixed in one direction: the owner never changes, the fence never goes down', async () => {
    const db = dbs.plain;
    const A = await workedProject(db);
    const B = await creatorWithCredits(db.pool, 1);
    await expect(db.pool.query(`update projects set creator_id = $2 where id = $1`, [A.projectId, B.creatorId])).rejects.toMatchObject({ code: '42501' });
    await expect(db.pool.query(`update projects set fence = 0 where id = $1`, [A.projectId])).rejects.toMatchObject({ code: '42501' });
  });
});

describe('REQ-TECH-77 for a project: every entry its work makes names it, and its report has each kind', () => {
  it('screening and model charges of a project are on its report, with provider cost, credits and the difference', async () => {
    const db = dbs.plain;
    const A = await workedProject(db);
    const unnamed = await db.pool.query(`select count(*)::int as n from credit_entries where creator_id = $1 and kind in ('model', 'screening') and project_id is distinct from $2`, [A.creatorId, A.projectId]);
    expect(unnamed.rows[0].n).toBe(0);
    const r = await projectReport(db.pool, A.projectId);
    expect(r.byKind.screening.providerCostUsdMicros).toBe(120);
    expect(r.byKind.model.providerCostUsdMicros).toBe(4_000);
    expect(r.total.providerCostUsdMicros).toBe(4_120);
    expect(r.byKind.model.differenceUsdMicros).toBe(r.byKind.model.creditsValueUsdMicros - 4_000);
    // the turn's own record of its cost agrees with the balance's entries
    const t = (await db.pool.query(`select cost_usd_micros from project_turns where project_id = $1`, [A.projectId])).rows[0];
    expect(Number(t.cost_usd_micros)).toBe(4_000);
  });
});
