// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): grants and triggers of BOTH
// migration sets (ledger and jobs) under plain Postgres and under both of Supabase's default-privilege
// set-ups (docs/evidence/supabase.md, 3.1 to 3.12; tests/sql/supabase-default-privileges-*.sql), for
// every table, sequence, function and schema; then what an extra privilege allows.
//
// REQ-TECH-30 (ledger tables), REQ-TECH-45 / 48 (jobs: changes refused by the database, no fourth
// attempt), REQ-TECH-26 (no reservation open forever). Tests named FAULT fail now.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase } from './helpers/jobs-db';
import { claimNextStage, failAttempt, readJob, sweepStaleJobs } from '../lib/jobs';

const SETUPS = ['plain', 'legacy', 'current'] as const;
type Setup = (typeof SETUPS)[number];
const dbs = {} as Record<Setup, LedgerTestDb>;
beforeAll(async () => {
  for (const s of SETUPS) dbs[s] = await createLedgerTestDb(`v2grants${s}`, s === 'plain' ? {} : { supabaseDefaults: s });
});
afterAll(async () => {
  for (const s of SETUPS) await dbs[s]?.drop();
});

const LEDGER_TABLES = ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries', 'cost_log', 'alerts'];
const JOBS_TABLES = ['jobs', 'job_stages', 'job_attempts'];
const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5 });

async function sequences(db: LedgerTestDb): Promise<string[]> {
  const { rows } = await db.pool.query(`select c.relname as sequence_name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S' order by 1`);
  return rows.map((r) => r.sequence_name);
}

async function asRole<T>(db: LedgerTestDb, role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('begin');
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

describe('verify2: privileges of every object of both migration sets', () => {
  for (const setup of SETUPS) {
    it(`[${setup}] functions and private schemas: none SECURITY DEFINER, none executable or usable by an API role`, async () => {
      const db = dbs[setup];
      const { rows } = await db.pool.query(
        `select n.nspname, p.proname, p.prosecdef,
                has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                  or has_function_privilege('service_role', p.oid, 'EXECUTE') as exec
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'ledger_private', 'jobs_private')`,
      );
      expect(rows.length).toBeGreaterThan(5);
      expect(rows.filter((r) => r.prosecdef || r.exec || r.nspname === 'public')).toEqual([]);
      for (const schema of ['ledger_private', 'jobs_private']) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          const u = await db.pool.query(`select has_schema_privilege($1, $2, 'USAGE') as u, has_schema_privilege($1, $2, 'CREATE') as c`, [role, schema]);
          expect(u.rows[0], `${role} on ${schema}`).toEqual({ u: false, c: false });
        }
      }
    });

    it(`FAULT [${setup}]: anon and authenticated hold no privilege on any sequence of either migration set`, async () => {
      const db = dbs[setup];
      const held: string[] = [];
      const seqs = await sequences(db);
      expect(seqs).toEqual(expect.arrayContaining(['ledger_entries_id_seq', 'jobs_seq_seq', 'job_attempts_id_seq']));
      for (const seq of seqs) {
        for (const role of ['anon', 'authenticated']) {
          for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
            const { rows } = await db.pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, 'public.' + seq, priv]);
            if (rows[0].ok) held.push(`${role}:${seq}:${priv}`);
          }
        }
      }
      expect(held, setup).toEqual([]);
    });

    it(`FAULT [${setup}]: service_role holds no DELETE, TRUNCATE, REFERENCES or TRIGGER on any table of either set, and no UPDATE on the append-only ones`, async () => {
      const db = dbs[setup];
      const extra: string[] = [];
      for (const table of [...LEDGER_TABLES, ...JOBS_TABLES]) {
        for (const priv of ['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          const { rows } = await db.pool.query(`select has_table_privilege('service_role', $1, $2) as ok`, ['public.' + table, priv]);
          if (rows[0].ok) extra.push(`${table}:${priv}`);
        }
      }
      for (const table of ['ledger_entries', 'cost_log', 'alerts']) {
        const { rows } = await db.pool.query(`select has_table_privilege('service_role', $1, 'UPDATE') as ok`, ['public.' + table]);
        if (rows[0].ok) extra.push(`${table}:UPDATE`);
      }
      expect(extra, setup).toEqual([]);
    });

    it(`[${setup}] a creator session writes nothing to the jobs tables and reads only its own`, async () => {
      const db = dbs[setup];
      const A = await makeCreator(db.pool, { autopilotCap: 1000 });
      const B = await makeCreator(db.pool, { autopilotCap: 1000 });
      const clock = new FakeClock();
      await newJob(db.pool, A.channelIds[0], clock);
      const jb = await newJob(db.pool, B.channelIds[0], clock);
      await workerStep(db.pool, { workerId: 'w', clock, config, onlyJobId: jb.id, behaviour: () => ({ do: 'stall' }) });
      const c = await db.connect();
      try {
        for (const table of JOBS_TABLES) {
          for (const stmt of [`insert into ${table} default values`, `update ${table} set job_id = job_id`, `delete from ${table}`, `truncate ${table} cascade`]) {
            const sql = table === 'jobs' ? stmt.replace('job_id = job_id', 'id = id') : stmt;
            await c.query('begin');
            await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [A.userId]);
            await c.query('set local role authenticated');
            await expect(c.query(sql), `${setup} ${sql}`).rejects.toMatchObject({ code: '42501' });
            await c.query('rollback');
          }
        }
        await c.query('begin');
        await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [A.userId]);
        await c.query('set local role authenticated');
        const seen = await c.query(`select creator_id from jobs`);
        await c.query('rollback');
        expect(seen.rows.every((r) => r.creator_id === A.creatorId) && seen.rows.length === 1).toBe(true);
      } finally {
        await c.end();
      }
    });
  }
});

describe('verify2: what those privileges allow', () => {
  for (const setup of ['legacy', 'current'] as const) {
    it(`FAULT [${setup}]: a creator-role connection resets the attempts sequence, and then no job of any creator can be claimed`, async () => {
      const db = dbs[setup];
      const C = await makeCreator(db.pool, { autopilotCap: 1000 });
      const clock = new FakeClock();
      // Some attempts exist, so a reset sequence collides with them.
      for (let i = 0; i < 3; i++) {
        const j = await newJob(db.pool, C.channelIds[0], clock);
        await workerStep(db.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: () => ({ do: 'finish' }) });
      }
      const victim = await newJob(db.pool, (await makeCreator(db.pool, { autopilotCap: 1000 })).channelIds[0], clock);
      const attack = await asRole(db, 'authenticated', (c) => c.query(`select setval('public.job_attempts_id_seq', 1, false)`)).then(() => 'setval accepted', (e) => `refused ${e.code}`);
      const claim = await claimNextStage(db.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: victim.id }, config)
        .then((c) => (c ? 'claimed' : 'none'), (e) => `claim failed: ${e.code}`);
      console.log(`[jobs-verify2] ${setup} sequence attack:`, attack, '/', claim);
      // Undo the attack (as the owner) so the tests after this one are not hit by it.
      await db.pool.query(`select setval('public.job_attempts_id_seq', (select coalesce(max(id), 0) + 1 from public.job_attempts), false)`);
      expect({ attack, claim }).toEqual({ attack: 'refused 42501', claim: 'claimed' });
    });

    it(`[${setup}] (N1 fixed) service_role cannot empty the jobs tables; the stuck job keeps its record and the backstop fails it and releases its reservation`, async () => {
      const db = dbs[setup];
      const C = await makeCreator(db.pool, { autopilotCap: 1000 });
      const clock = new FakeClock();
      const j = await newJob(db.pool, C.channelIds[0], clock);
      for (let i = 0; i < 2; i++) await workerStep(db.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: () => ({ do: i === 0 ? 'finish' : 'stall' }) });
      expect((await readJob(db.pool, j.id))!.stage).toBe('timeline');
      const attack = await asRole(db, 'service_role', (c) => c.query(`truncate public.jobs, public.job_stages, public.job_attempts`))
        .then(() => 'truncate accepted', (e) => `refused ${e.code}`);
      const sweeps = [];
      for (let k = 1; k <= 3; k++) {
        const s = await sweepStaleJobs(db.pool, { now: new Date(clock.now().getTime() + k * 86_400_000) }, ledgerTestConfig({ reservationMaxAgeSeconds: 600 }));
        sweeps.push(s.skippedJobs.filter((x) => x.jobId === j.id).map((x) => x.reason).join());
      }
      const open = await db.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [j.id]);
      console.log(`[jobs-verify2] ${setup} truncate attack:`, attack, JSON.stringify({ sweeps, open: open.rows[0].n }));
      // Phase 3: the expected `open: 1` was this test's own mistake, never reached while the attack
      // succeeded. With the attack refused the job is still there, stuck at its timeline with its
      // reservation open, and the sweeps run a day and more later: REQ-TECH-26 says that reservation is
      // released and its job failed. So: refused, nothing left open, the job failed as stuck.
      const after = await readJob(db.pool, j.id);
      expect({ attack, open: open.rows[0].n, state: after?.state, endCode: after?.endCode, firstSweep: sweeps[0] })
        .toEqual({ attack: 'refused 42501', open: 0, state: 'failed', endCode: 'stuck', firstSweep: '' });
    });
  }

  it('FAULT [legacy]: service_role can delete a stage\'s attempts, after which the stage is attempted a fourth and fifth time (REQ-TECH-48, REQ-PROD-50)', async () => {
    const db = dbs.legacy;
    const C = await makeCreator(db.pool, { autopilotCap: 10_000 });
    const clock = new FakeClock();
    const j = await newJob(db.pool, C.channelIds[0], clock);
    await workerStep(db.pool, { workerId: 'w', clock, config, onlyJobId: j.id, behaviour: () => ({ do: 'finish' }) });
    let attempts = 0;
    let deleted = 'not tried';
    for (let round = 0; round < 6; round++) {
      const c = await claimNextStage(db.pool, { workerId: `w${round}`, now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: j.id }, config);
      if (!c) break;
      attempts++;
      await failAttempt(db.pool, { jobId: j.id, fence: c.fence, stage: c.stage, error: 'e', now: clock.now() }, config);
      if (round === 1) {
        deleted = await asRole(db, 'service_role', (x) => x.query(`delete from public.job_attempts where job_id = $1`, [j.id]))
          .then((r) => `deleted ${r.rowCount}`, (e) => `refused ${e.code}`);
      }
    }
    console.log('[jobs-verify2] attempts after delete:', deleted, attempts);
    expect({ deleted, attempts }).toEqual({ deleted: 'refused 42501', attempts: 3 });
  });
});
