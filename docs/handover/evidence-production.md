# Handover: production choices evidence (Source curator, 2026-12-05)

Task: write `docs/evidence/production-choices.md` with four sections: (1) where the three
always-on programs run (Modal, Fly.io Machines, Railway); (2) Supabase for real customers;
(3) ElevenLabs plan changes, failed renewals, refunds, per-request billing read-back;
(4) video file size for TikTok, Reels, Shorts, FFmpeg capped CRF, and a size table. Only that
file and this one may be written.

## Done

- Read role (`docs/ORCHESTRATION.md` §4) and house style (`provider-costs.md`,
  `elevenlabs-credits.md`, `worker-hosts.md`).

- Section 1 written (Modal Servers/Functions/Sandboxes, Fly.io, Railway, comparison table, "cannot
  do" list). Key facts: Modal Server SIGTERM + 30 s (exit_grace_period is before SIGTERM, for
  in-flight requests); no published max lifetime for a warm container; Sandbox ≤ 24 h; no i6pn on
  Sandbox.create; Fly kill_timeout ≤ 300 s best-effort; Railway draining default 0, max not found;
  Railway docs say per-minute, pricing page says per-second (conflict recorded).

- Section 2 written (pausing after 7 days, resume up to 1 year / Free resume ≤ 1 GB; Pro daily
  backups 7 days, Storage objects NOT in backups; PITR ~$100/7 days; built-in mail only to team
  members, 2/hour, custom SMTP 30/hour then configurable; file limit 50 MB Free / 500 GB Pro;
  pooler table; Pro $25 inclusions; auto-linking removes unconfirmed identities; CA cert from
  dashboard, psql example verifies the session pooler).

- Coordinator's additions done: §2.9 (Confirm email: session null until confirmed,
  `email_not_confirmed`, `email_confirmed_at`; custom SMTP steps) and §3.5/§3.6 (refund credits:
  not stated; one subscription per account / duplicate charges: not found).
- Section 3 written (upgrade: pay new plan's fee, new cycle, unused credits carried; annual
  prorated; failed renewal: Terms allow suspension, no grace period published; refund: 14 days and
  no quota used, Terms say "All sales are final"; `character-cost` header in API intro; history
  `character_count_change_from/to` + `request_id`; failed-request billing still not found).

- Section 4 written (TikTok API 4 GB / 23–60 fps / 360–4096 px; YouTube 1080p 8 Mbps at 24–30
  fps, Shorts ≤ 3 min and ≤ 1080p, 256 GB; Reels 300 MB, 25 Mbps VBR max, 23–60 fps, 1920 wide;
  FFmpeg crf + maxrate/bufsize from ffmpeg-codecs.html; size table: 60 s at 8 or 12 Mbps exceeds
  Supabase Free's 50 MB).
- "Not found" and "Could not be read" lists written. No machine paths in either file.

## In the middle of

- Nothing.

## Remaining

The report to the coordinator.

## Traps

- Quote only from pages read today; never from memory. No paid request, no `.env`, no project
  names in queries. No absolute paths from this machine in either file.
