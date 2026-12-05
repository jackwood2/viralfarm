# Handover: email receiving evidence (Source curator, 2026-12-05)

Task: write `docs/evidence/email-receiving.md`: receiving `support@<domain>` (an `.art` domain on
Netlify DNS, NS1 name servers) into an existing Gmail inbox, at little or no cost. Netlify DNS
(email offered or not, how a record is entered, the name field for the apex, MX/TXT at the apex
beside the site's records); ImprovMX, Forward Email, Zoho Mail free plan (Cloudflare Email Routing
only to quote that it needs Cloudflare DNS); interaction with the existing Resend records
(`send` MX + SPF, `resend._domainkey`, `_dmarc p=none`); Gmail "Send mail as" and forwarded spam;
checklist and comparison table (no recommendation in the file). Only that file and this one may
be written. No commits.

## Done

- Read role (`docs/ORCHESTRATION.md` §4) and house style (`docs/evidence/email-sending.md`).

- Netlify read: docs `dns-records.md` (types; Add new record; "host records for other services ...
  as long as you host at least one website"), `netlify-name-servers.md` ("similar to
  `dns1.p01.nsone.net`"), support guide 178 ("Netlify does not provide email services"; Name "just
  the @ symbol"; TTL default 3600), guide 17430 (NETLIFY records conflict only with A/AAAA/CNAME),
  API `dnsRecordCreate` fields (type, hostname, value, ttl, priority...). Forum threads 135855,
  165657, 155222: users report a second apex TXT/MX not served; staff "refreshed these records".
- ImprovMX read (guides as HTML stripped; pricing.md): Free 1 domain, 25 aliases, 500/day, 50 MB,
  0 SMTP; Light $50/yr; Premium $9/mo; MX mx1 (10) / mx2 (20); SPF `v=spf1
  include:spf.improvmx.com ~all`; Netlify guide uses Name `@`; catch-all `*` default; stores only
  until forwarded; SRS custom; ARC signs; since 2026-04-10 no own DKIM on forwarded mail (conflict
  with older "How is incoming email processed" page); TLDs refused .tk .ml .ga .cf .gq; SMTP paid
  only; Gmail send-as via smtp.gmail.com on free (no SPF/DKIM).
- GOOGLE: "Send as" for third-party addresses ends January 2027; "Prior to January 2027, we will
  restrict new configurations" (mail/answer/17101213, 22370). Big finding.

- Google read: mail/answer/175365 (forwarding to Gmail), a/answer/81126, a/answer/10683907 ("Each
  domain can have one SPF record"), a/answer/10685031 (SPF per subdomain; `@` for host).
- Forward Email read (FAQ HTML, pricing): free plan TLD allowlist does NOT include `art` => paid
  ($3/mo Enhanced) needed; MX mx1/mx2 priority 0; TXT `forward-email=`; SPF `v=spf1 a
  include:spf.forwardemail.net -all`; free = forwarding only, no sending; memory-only forwarding;
  SRS automatic; ARC; 50 MB; free plan aliases "publicly searchable".
- Zoho read (help .md): Free plan 5 users, 1 domain, 5 GB, web-only; NO email forwarding and NO
  IMAP for new free sign-ups; free only in "selected data centers"; MX mx/mx2/mx3 10/20/50; SPF
  `include:zohomail.com`; TXT `zoho-verification=...`; Mail Lite from US$1 / £0.80 user/month
  (annual). Incoming size 40 MB.
- Cloudflare: "available to customers using Cloudflare as an authoritative nameserver".
- Resend: MX on `send` "will not affect your existing records on the root domain"; Resend
  receiving + Inboxes exist (3 inboxes free; received mail counts against 100/day quota).

- `docs/evidence/email-receiving.md` written: §1 Netlify, §2 ImprovMX, §3 Forward Email, §4 Zoho
  Free, §5 Cloudflare, §6 interaction with Resend (MX/SPF/DMARC; Resend receiving + Inboxes),
  §7 Gmail Send-as end and forwarding spam, §8 checklist (ImprovMX Free, the only free option the
  pages do not exclude), §9 comparison, conflicts, Not found, Could not be read. No recommendation
  in the file. No machine paths. `node tools/check-rtm.js` still passes (no REQ touched).

## Status

- Complete. Final message sent to the coordinator with the recommendation (in the message only).
