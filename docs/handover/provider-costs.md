# Handover: provider costs (Source curator, 2026-12-04)

Task: write `docs/evidence/provider-costs.md`: every way Anthropic, ElevenLabs, Modal, Supabase,
Stripe and Vercel can bill us, how to read the bill by program, and a closing table of charges our
pricing does not cover. Only that file and this one may be written.

## Done

- Read role, house style (`modal-sandboxes.md`, `elevenlabs-credits.md`).
- Anthropic: §1 written (prices, cache, images, web search, failed requests, tax, spend caps,
  Usage and Cost Analytics API, llms.txt and docs MCP server).

- ElevenLabs: §2 written (characters, counting rule, voice multiplier, plan fees, PAYG, usage
  analytics API, request log API).
- Modal: §3 written, including §3.4 "Sandbox or Function for the render" (coordinator's
  request). Both owner facts confirmed (250 containers + 10 GPUs on Starter; $0.04/GiB egress past
  1 TiB). GPU-Sandbox CPU/memory rate: pages point both ways; recorded as such.
- Supabase: §4 written (egress $0.09/$0.03 per GB past 250 GB, storage GB-hours, spend cap,
  no billed-usage endpoint in the Management API, logs lack response bytes).
- Stripe: §5 written (US and UK pages both quoted: account country unknown; 0.7% Billing fee on
  subscriptions; refunds keep fees; disputes; balance transactions tie fees to payments).
- Vercel: §6 written (Hobby is non-commercial by the terms; Pro $20 + seats; Flat Rate CDN 1 TB;
  $0.15/GB on demand; functions max 800 s; FOCUS charges API daily).

- Closing table (§7) and not-found list (§8) written.

## In the middle of

- Nothing. Both files checked (no machine paths; section numbers right).

## Remaining

The report to the coordinator. Optional follow-ups: confirm with Modal whether SDK file copy-out is
billed as egress; confirm the Stripe account's country; a Verifier to check rows 10–12 of §7.

## Traps

- Quote only from today's pages; never from memory (prices changed recently).
- No absolute paths from this machine in either file. No paid request, no `.env`.
- Stripe's prices depend on the account's country, which no repo file states; §5 quotes US and UK.
- The session crossed midnight: Anthropic was read 2026-12-04, the rest 2026-12-04/05.
