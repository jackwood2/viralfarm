# Handover: Verifier day 2, fork E (Supabase database and storage)

IN PROGRESS. Parent: docs/handover/verify-day2.md. Report section goes back to the parent, not into the report.

## Task

Commits 539278b (project files on Supabase Storage, REQ-TECH-90) and cb784a5 (database scripts applied to a real
Supabase project). Local suites; remote suites with SUPABASE_REMOTE_TESTS=1; own remote attacks in
tests/supabase-verify6-remote.spec.ts (skipped by default); pool audit (every pg Pool/Client in lib/ and tools/);
mutation testing on copies in tmp/v6-e/.

## Done

1. Read the 539278b product diff, supabase-storage handover, research file, both remote tests.
2. Local: project-store 22/22, project-store-supabase 13/13. Remote (SUPABASE_REMOTE_TESTS=1):
   supabase-remote 8/8 (129 s; so the payments migration is NOT applied remotely: the test asserts
   no function in public), req-tech-90 17/17 (100 s; CDN-cached link stopped 36 s after the delete).
3. Noted so far: per-creator counting of what is stored and sent not built (README says so);
   removeProjectFiles not wired to any project deletion (check callers).

4. Remote probes (scratchpad scripts, read-only, restored): session pooler ignores `options=-c role=`
   (current_user postgres); TRANSACTION pooler (port 6543): a session-level `set role service_role` on
   client A was seen by client B (10/10 queries) -> role/claims leak across clients; reset and checked
   (6 fresh connections = postgres). postgres and service_role both BYPASSRLS; postgres (owner) has
   DELETE/UPDATE/TRUNCATE everywhere; `project_commands`, `creators`, `channels`, `budget_caps`,
   `cap_periods` have no guard trigger; postgres CAN `set local session_replication_role = replica`
   (turns every guard trigger off). OpenAPI root needs the secret key (401 anon); pg_graphql not
   enabled; Realtime publication empty (a postgres_changes join on credit_entries is refused).
5. Pool audit: pools created only in tools/ops/run-scheduler.ts (DATABASE_URL, no set role),
   tools/studio/server.ts + db.ts (local studio DB; refuses the remote main DB), tools/wait-for-db.mjs.
   lib/ takes pools from callers; only lib/payments has `dbRole` (`set local role`, main txn only;
   its pre-checks and lib/payments/checkout.ts/plan.ts run on the connection's role).
6. REQUIREMENTS drift: REQ-TECH-90 and REQ-TECH-92 cite REQ-PROD-67 (frame marks) for deletion;
   REQ-TECH-10 still says "the magic link". No product operation deletes a project.

7. tests/supabase-verify6-remote.spec.ts written and run: 12/12 pass (103 s), cleanup verified
   (test buckets 0, test users 0, their creators rows 0, product bucket empty). Findings: side
   channels (filter/order/embed on hidden columns) refused; ES256 tokens, 4 forgeries refused; deleted
   user B's token still read its creators row (200, 3586 s left; Auth /user 403); owner-only rights
   on 34/34 tables, unguarded: budget_caps, cap_periods, channels, creators, ops_task_runs,
   payments_checkouts, payments_customers, payments_subscriptions, project_commands; transaction
   pooler leak reproduced (role AND request.jwt.claims); signed link: 6 path tricks, other bucket,
   6 bad tokens refused; expired link refused even when cached; overwritten object served stale
   from CDN ~51 s.
8. NOTE: during this run the web-app agent APPLIED supabase/migrations/20261205020000_payments.sql to
   the remote (its handover docs/handover/web-app.md item 12a) and edited tests/supabase-remote.spec.ts
   (uncommitted, theirs). The remote also held 1 creators row not mine at 02:29 (theirs).

9. tests/projects-verify6-links.spec.ts (local, stand-in + local Postgres): 3 pass, 1 FAULT fails
   (medium: nothing records what a signed link sends per creator). RISKs: MEDIA_LINK_SECONDS no
   ceiling (10-year link signed); no project deletion operation (rows stay after removeProjectFiles).
10. Mutation running: tmp/v6-e/mutate.py (32 mutants of supabase-store.ts and read.ts against
   project-store, project-store-supabase, projects-verify6-links), log tmp/v6-e/mut.log.

11. Mutation done (tmp/v6-e/mut.log, mut2.log): 21 of 32 killed. Survivors: S1 (429 not retried),
   S6 (secret scrub in errors removed), S9 (move lost-answer guard; near-equivalent), S10 (list's own
   prefix filter; redundant with the server), S13 (range from a whole-object 200), S14 (length check),
   S20 (plain http to any host), S21 (delete batch size), R3 (a replaced video still linkable),
   R5 (referenceLink any file kind), R7 (reference link ignores MEDIA_LINK_SECONDS; the remote run
   would kill it). R4 killed only by the new cross-project test.
12. Final remote state: bucket project-files (private) only; 0 Auth users; no container started.

DONE: handed back to the parent.

## Next

0. (done)
1. (done) Pool audit (grep new Pool / new Client in lib/ tools/).
2. Write tests/supabase-verify6-remote.spec.ts (users, anon, Data API, GraphQL, Realtime, Storage, links).
3. Mutation on tmp/v6-e/.
