-- A turn handed over at a normal stop of the worker (lib/projects' ProjectWorker.drain, tools/worker/run-worker.ts on
-- SIGTERM) gets its own outcome, `handed_over`, instead of `crashed` (docs/DECISIONS-REVIEW.md, R-7): it stopped at a
-- save point and another worker carries it on, so nothing was lost and nothing is raised, refunded or counted as a crash.
-- Like every turn it records what it was charged (cost_usd_micros, micro_credits); as it lost nothing, its lost_* columns
-- stay null (the shape check of 20261204070000_projects.sql already ties them to `crashed` alone). Real crashes are
-- unchanged.
alter table public.project_turns drop constraint project_turns_outcome_check;
alter table public.project_turns add constraint project_turns_outcome_check
  check (outcome in ('question', 'intermediate', 'video', 'out_of_credits', 'failed', 'crashed', 'stopped', 'handed_over'));
