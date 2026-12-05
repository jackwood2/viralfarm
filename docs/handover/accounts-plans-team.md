# Handover: unconfirmed email, free allowance, changing plan, the team's page (logs, blocking), the team's agents' read-only tool, the database certificate

Implementer (docs/ORCHESTRATION.md role 2), 2026-12-05, branch `yesh/overnight-2026-12-04`. Kept current after
every step; the session can be cut off without warning. Everything here is an Implementer's claim, not verified.

Items: (1) `REQ-PROD-38` unconfirmed email refused; (2) `REQ-MON-15` free allowance; (3) `REQ-MON-16` changing plan;
(4) `REQ-PROD-79` project log lines, blocking, alert dealt with without refund; (5) `REQ-TECH-94` tools/support/;
(6) database CA certificate; (7) apply new migrations remotely, extend tests/supabase-remote.spec.ts, run remote tests.

Not to touch: lib/runner, lib/voice, lib/render, lib/host, lib/commands, lib/gateway, worker/, engine/, tools/worker
(unless blocking must be enforced there), existing migrations, tests/chaos/, tests/req-tech-93.spec.ts,
web/tsconfig.json (another agent's uncommitted change), REQUIREMENTS.md, RTM.md, docs/evidence/, docs/verification/,
tests/*-verify*.

## Progress

- [x] 0. reading done (ORCHESTRATION, BUILD-PLAN rules, DECISIONS 100-121, the rows and RTM rows, production-choices 2
      and 3, the three handovers, the READMEs, web/server, lib/payments webhook/checkout/plan, lib/credits, stand-ins)
- [x] Stripe experiment in TEST mode (scratch script, test clock, deleted after): see "Stripe facts" below.
- [x] 1 migrations written, apply on a fresh local DB: 20261205130000_free_allowance_and_plan_change.sql,
      20261205130100_creator_blocks.sql, 20261205130200_team_agent_reads.sql
- [x] 2 lib/credits: kinds free_allowance, plan_change; buckets free bucket; grantFreeAllowance (advisory lock
      7015015015), freeAllowanceGrants, freeAllowanceAccounts, grantPlanChange; balanceParts.freeMicroCredits
- [x] 3 lib/payments: change.ts changePlan; webhook grants subscription_update (plan_change) + price_id on grants;
      planFor paidPlanKey/changesAt; stand-in POST /v1/subscriptions/:id. tests/req-mon-16.spec.ts 7/7.
- [x] lib/credits noteEmailConfirmed (confirmation + allowance in one transaction). tests/req-mon-15.spec.ts 5/5.
      Updated Implementer tests: req-mon-07 (planFor's two new fields), payments-plans (message), req-mon-12-stripe
      (subscription_update now grants: the "another kind" case uses subscription_threshold). Passing: payments-plans 6,
      req-mon-07 8, req-mon-12-stripe 6, req-mon-14-plan-end 9, req-mon-14 26, credits-verify3-buckets 3, credits-verify5-view 11.
- [x] 4 lib/projects/block.ts (blockCreator, unblockCreator, blockState, isBlocked); worker.ts claim skips blocked
      creators (one added condition; ANOTHER AGENT is editing worker.ts and tools/worker/run-worker.ts at the same time:
      my edits are the creator_blocks conditions only); run-worker.ts resume sweep skips blocked creators and counts
      plan_change and free_allowance as arriving credits.
- [x] 5 web (written, typecheck clean, NOT yet built or tested): server/guard.ts (requireCanWork, accountState,
      seeConfirmation); guard on POST /api/projects, send, references, payments/checkout (+ planKey), new
      payments/change; callback records confirmation; /api/me account state; components/AccountNote in the (app) layout;
      Credits page: plans, change plan, waiting change, free credits; team: account card + block form, resolve-alert
      form, log lines, project detail page (/team/creators/:id/projects/:pid), free allowance summary on /team;
      routes /api/team/block, /api/team/alert; HttpError.extra; run.mjs passes FREE_ALLOWANCE_ACCOUNTS, PLANS,
      PLAN_END_KEEP_CREDITS, TEAM_MEMBERS, DATABASE_CA_FILE, DATABASE_TLS_INSECURE. Auth stand-in: allowUnconfirmedSignIn,
      confirm(email).
- [x] 7 DB CA: docs/setup/database-certificate.md (dashboard only; no stable public address documented, so no fetch
      script); tests/helpers/remote-db.ts; supabase-remote, web-supabase-remote, req-tech-90 use it. For my own remote
      runs: the root read from the pooler's chain, scratchpad file (not the repo), fingerprint in the doc.
- [x] 6 tools/support: reads.ts (statementFor, runRead), team-read.ts (CLI, JSON), access.ts (issueAccess,
      revokeAccess), issue-access.ts, revoke-access.ts. tests/helpers/team-fixture.ts. tests/req-tech-94.spec.ts 6/6
      (local). docs/setup/team-agent-access.md written. Remote check for tech-94: in supabase-remote (TODO).
- [x] lib/projects/projects.ts: sendInput and requestRemake refuse a blocked creator before screening (BLOCKED_MESSAGE,
      exported). tests/req-prod-79-block.spec.ts 2/2.
- [x] tests/req-prod-38-unconfirmed.spec.ts 2 passed, 1 skipped (remote) with VF_WEB_DIST_DIR=.next-accounts (my
      build folder, built 09:37).
- [x] tests/req-prod-79.spec.ts extended (logs, detail, alert without refund, block, allowance list): 12/12. Fixed on
      the way: no FOR UPDATE on alert_resolutions (service_role may not update it).
- [x] creator_blocks_id_seq revoked from the API roles (jobs-verify2-grants found it). That suite still fails 2 cases,
      on voice_attempts_id_seq: ANOTHER agent's migration 20261205140000_voice_attempts.sql, not mine.
- [x] 9 REMOTE APPLIED (2026-12-05), TLS verified with the CA: local grant suites first (ledger-verify-rls 8/8,
      projects-db 14/14, req-tech-77 15/15, jobs-verify2-grants 15/17: the 2 are voice_attempts); the 24 earlier files
      all applied with the same bytes; trial of my 3 in ONE transaction rolled back (3 schemas inside, 0 after); then
      applied in one transaction, one row each in supabase_migrations.schema_migrations:
        20261205130000_free_allowance_and_plan_change.sql 05d028816af8cfd0dc354aefa6bab7bd5feefcb036d63cc04a31d6f81696e86f
        20261205130100_creator_blocks.sql                 6eb3b872c71d96cd0f9e1e76bfefa7772df34ca4ece5051d7222796741f964b2
        20261205130200_team_agent_reads.sql               e5991c3ea8824d31d078dbe54b409d2164dde67568a7f8aca45b254872ae1bac
      NOT applied by me: 20261205140000_voice_attempts.sql, 20261205150500_program_heartbeats.sql (other agents').
      Undo: drop schema team_reads, team_logs cascade; drop table team_private.agent_credentials; drop role
      viralfarm_team_reader (after revoking every vf_agent_* login); drop trigger projects_block_guard on projects,
      creators_confirmation_fixed on creators; drop table creator_blocks, free_allowance_grants; drop schema
      accounts_private cascade; alter table creators drop column email_confirmed_at; payments_grants drop column
      price_id and re-create its kind check without plan_change; credit_entries: re-create the kind and shape checks of
      20261204060000_credits.sql, drop index credit_entries_one_free_allowance, re-create due_unexpired from that file.
- [x] remote runs (SUPABASE_REMOTE_TESTS=1, DATABASE_CA_FILE = the root from the pooler's chain, scratchpad):
      supabase-remote 11/11 (incl. the agents' door through the pooler), req-prod-38-unconfirmed 3/3 (incl. the real
      Auth part). Afterwards: 43 public tables all empty, 0 vf_agent roles, 0 credential rows, 0 disabled triggers,
      0 Auth users.
- [x] READMEs: lib/credits, lib/payments, lib/projects, web. tools/payments/stripe-setup.ts: extraPlans.
- [x] tests/req-mon-16-stripe-test-mode.spec.ts with STRIPE_TEST_MODE_TESTS=1: 2/2 (upgrade: 49.00 charged in full,
      subscription_update, new period from the clock's day, 20,000 + 60,000; next cycle 49.00, trimmed to 15,000 + 60,000.
      Downgrade: no invoice at the change, same billing dates; at the period end a 19.00 subscription_cycle invoice,
      trimmed to 5,000 + 20,000). Clocks deleted.
- [x] root typecheck clean; check-rtm: all 191 live requirements have a row; web/.env.example names the new settings.
- [x] neighbours, one file each, all passing: req-mon-12 5, req-mon-13 6, req-mon-13-stripe 7, req-mon-08 17,
      payments-fix-day2 22, payments-duplicate-refund 5, payments-transient 4, payments-verify7-attacks 10, req-prod-64 7,
      credits-swap 7, credits-return 4, projects-stop-step-remake 13, projects-handover-busy 6, req-prod-63 2,
      req-prod-65 4, service-pool 5, db-limits-tls 7; web (built in .next-accounts): req-prod-38 5, 39 3, 40 1, 73 3,
      74 2, 76 1, 77 3, req-tech-92 3, req-prod-78 13 (+6 remote skipped), payments-verify7-web 2, req-tech-91 5.
- [x] final: req-mon-15 5, req-mon-16 7, req-tech-94 6, req-prod-79-block 2, req-prod-38-unconfirmed 2 (+1 remote,
      passed separately), req-prod-79 12, payments-plans 6, req-mon-07 8, req-mon-12-stripe 6, req-mon-14 26. Forced web
      build into web/.next-accounts succeeded. Secret scan of my files: clean.

TASK COMPLETE apart from "Not done" below.

## Not done / for whoever is next

- RTM rows not touched (Verifier's file). Tests for the rows: REQ-PROD-38 -> tests/req-prod-38-unconfirmed.spec.ts;
  REQ-MON-15 -> tests/req-mon-15.spec.ts; REQ-MON-16 -> tests/req-mon-16.spec.ts and
  tests/req-mon-16-stripe-test-mode.spec.ts; REQ-PROD-79 -> tests/req-prod-79.spec.ts and req-prod-79-block.spec.ts;
  REQ-TECH-94 -> tests/req-tech-94.spec.ts and tests/supabase-remote.spec.ts (its REQ-TECH-94 test).
- web-supabase-remote.spec.ts and req-tech-90.spec.ts now take DATABASE_CA_FILE but were NOT run by me.
- jobs-verify2-grants fails 2 cases on voice_attempts_id_seq (another agent's 20261205140000_voice_attempts.sql).
- The tool server (MCP) for the team's agents: described, not built. `content` cannot reach Storage's files.
- Tests first was not strictly followed: tests and code were written in the same steps.
- [x] supabase-remote.spec.ts extended (free_allowance_grants, creator_blocks team-only; accounts_private, team_logs,
      team_reads private; team_reads checked apart; a credential issued, reads through the pooler, denials, revoke);
      removeRows also deletes free_allowance_grants and creator_blocks. Not yet run.
      [ ] 7 DB CA  [ ] 8 tests (mon-15, prod-38-unconfirmed, prod-79-team, tech-94, mon-16 test-mode)  [ ] 9 remote apply
      [ ] 10 final runs

## Design (decided here; listed for Yesh)

- Confirmation: creators.email_confirmed_at, recorded once the server sees Supabase's `email_confirmed_at` on the
  session's user (supabase.auth.getUser(): Auth asked with the session's own token). Guard on POST /api/projects, send,
  references, checkout, plan change. Reading stays allowed. Free allowance granted in the same step.
- Free allowance: credit_entries kind `free_allowance`; table free_allowance_grants (seq unique, creator unique); granted
  under `lock table ... share row exclusive` so the count is exact; FREE_ALLOWANCE_ACCOUNTS default 0. Spending: plan,
  then free, then bought (buckets.ts and the SQL port due_unexpired both changed).
- Upgrade grant: credit_entries kind `plan_change` (plan credits, no month, no trim), keyed by the invoice.
- Plan change mechanism (MON-16): upgrade = POST /v1/subscriptions/:id items[0][id,price], billing_cycle_anchor[type]=now,
  proration_behavior=none, payment_behavior=pending_if_incomplete -> invoice `subscription_update`, full new price, new
  period from now (measured). Downgrade = same item price change with proration_behavior=none and no anchor reset ->
  no invoice now; the next `subscription_cycle` invoice is at the cheaper price (measured), granted by the existing path
  with the new plan's cap and credits. Paid plan = latest paid invoice's price (Stripe) / payments_grants.price_id (DB).
- Blocking: creator_blocks (append-only log, latest row = state); trigger refuses queueing/claiming a blocked
  creator's project (takes KEY SHARE on the creator row; the block takes FOR UPDATE); claim query skips blocked
  creators; the resume sweep (tools/worker) skips them; at block: queued taken off the queue, running turn asked to stop.
- Team agents: schema team_reads, SECURITY DEFINER functions (owner postgres, search_path ''), EXECUTE only to the
  NOLOGIN group role viralfarm_team_reader; per-person LOGIN roles (member of it) made by tools/support/issue-access;
  every function writes team_actions first (actor from team_private.agent_credentials by session_user).

## Stripe facts (test mode, measured 2026-12-05 with a test clock)

- New subscriptions are `billing_mode: flexible` on API 2026-11-18.endive.
- Upgrade call above: accepted (object form of billing_cycle_anchor); invoice billing_reason `subscription_update`,
  paid 4900 (full price), one line, period from the change to one month later; no pending_update (card paid).
- Downgrade (price change, proration none, no anchor): no new invoice; at the period end an invoice
  `subscription_cycle` for 1900 at the cheaper price; subscription active on the cheaper price.
- A second plan price was created in the test account: lookup key viralfarm_plan_monthly_4900_usd (product
  viralfarm_plan).

## Decisions no requirement settles (made here; for Yesh to confirm or change)

1. Unconfirmed: what decides is Auth's own `email_confirmed_at` of the session's user, asked of Auth with the session's
   token (getUser), recorded once on creators.email_confirmed_at (never asked again). Creating a project counts as
   starting work (refused); stopping, deleting, reading and Stripe's portal stay allowed (so a blocked or unconfirmed
   creator can still cancel a plan).
2. Free allowance: given when first seen confirmed (the sign-in callback, any guarded route, any signed-in page load);
   FREE_ALLOWANCE_ACCOUNTS is 0 when unset; FREE_TIER_CREDITS is its amount (the row's words); a voice charge's return
   gives back the free credits it drew. Spending order and no expiry: as the row proposes, awaiting the owner.
3. Plan change: a plan at the same price as the paid one is treated as a downgrade (at the period's end); a paid
   `subscription_update` invoice for a configured plan in full is granted however it was made (also from Stripe's
   dashboard); an upgrade whose payment fails changes nothing (Stripe's pending update); an upgrade's notice arriving
   after a later month already started is raised, not granted; a plan ending while a downgrade waits is trimmed with the
   waiting (cheaper) plan's planEndKeepCredits (the subscription's price).
4. Blocking: queued work is taken off the queue (not held for the unblock); a pause for credits stays a pause; Stripe's
   renewals still grant; a message being screened at the moment of the block keeps its screening charge and is refused
   when it would be queued.
5. An alert dealt with without a refund: the same alert_resolutions row, no refund entry, the reason as its note.
6. The agents' door: SECURITY DEFINER functions in schema team_reads (the only ones in the repository: needed so a read
   cannot happen without being recorded); per-person Postgres login roles; `content` returns what the database holds
   (inputs, record, versions' manifests, log lines with content), not Storage's files; `find` by email reads auth.users
   when the owner may (works on the real project? not checked: the remote test finds by id).
7. Log lines come from the database's records (turns, the conversation record's tool calls, commands, containers, model
   calls, alerts); a tool's duration is the time between its call's and its result's record entries (as written).
8. Database certificate: no fetch script (no stable address documented); the dashboard steps are in
   docs/setup/database-certificate.md.
