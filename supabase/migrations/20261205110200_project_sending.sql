-- REQ-PROD-74 as now worded ("a message sent while the agent works is refused with a plain note that the agent is busy,
-- and nothing is charged for it") and docs/DECISIONS-REVIEW.md R-9: a message must be refused as busy BEFORE its
-- screening request is made, not after (two sends at once from two tabs were both screened and charged, then one was
-- refused). lib/projects' sendInput now takes the project for the one message it is screening, under the project's
-- row lock, before screening: a second send meanwhile finds it taken and is refused at once, with no request made.
--
--   projects.sending_input_id   the input being screened now (its row is written after screening)
--   projects.sending_until      when that hold lapses by itself (a web server that died while screening); the lapse is
--                               SEND_HOLD_SECONDS after it was taken, longer than a screening may take
alter table public.projects add column sending_input_id uuid;
alter table public.projects add column sending_until timestamptz;
alter table public.projects add constraint projects_sending_shape check ((sending_input_id is null) = (sending_until is null));
