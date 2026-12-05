# Handover: email sending evidence (Source curator, 2026-12-05)

Task: write `docs/evidence/email-sending.md`: Supabase custom SMTP (fields, dashboard place, rate
limit, recommended providers, templates, sender, Confirm email, deliverability); Resend, Postmark,
Amazon SES (SMTP settings, Supabase integration, free and first paid tier, limits, new-account
restrictions, DNS records, `.art`/TLD restrictions, transactional stream, data location,
suppression); Google and Yahoo sender rules; owner checklist and comparison table (no
recommendation in the file). Only that file and this one may be written. No commits.

## Done

- Read role (`docs/ORCHESTRATION.md` §4) and house style (`production-choices.md` §2).

- Supabase read (auth-smtp, email-templates, rate-limits, rate-limits/change, general-config,
  going-into-prod, KB "Not receiving Auth emails"). Providers named, in order: Resend, AWS SES,
  Postmark, Twilio SendGrid, ZeptoMail, Brevo. Custom SMTP => 30/hour, raise in Auth > Rate Limits.
  Warnings: email tracking breaks links; separate auth subdomain; "AI" topics flagged as spam-prone.
- Resend read: smtp.resend.com 465/587 etc, user `resend`, password = API key; Supabase
  integration in Resend settings > Integrations (creates API key, configures SMTP; Resend says
  default 25/hour = conflict with Supabase's 30); free 100/day, 3,000/month, 3 domains; Pro $20
  50k; quota hit => 429, not queued; no sandbox, no approval; records MX+TXT on `send` (SPF) +
  TXT `resend._domainkey` (DKIM) (newer domains may get CNAMEs); subdomain recommended; tracking
  off by default; data in US, 30 days; suppression on hard bounce, removable by hand. No TLD rule.

- Postmark read: smtp.postmarkapp.com ports 25/2525/587 STARTTLS; SMTP token (Access/Secret
  key) per stream; Postmark's own Supabase guide gives the Supabase dashboard field names (Sender
  email, Sender name, Host, Port number 587, Username, Password, Minimum interval) and says
  Supabase's default is "3 emails per hour" (conflict with Supabase's 2); free 100/month, no
  overages; first paid Basic $15 for 10,000; paid plans never paused; approval: manual review
  "less than 24 hours on weekdays", until then only to own verified domains; sign-up refuses
  Gmail/Yahoo addresses (blog 2022-08-16); DKIM TXT + Return-Path CNAME pm-bounces -> pm.mtasv.net;
  link tracking off by default; data in US, 45 days; hard bounce reactivatable, spam complaint only
  via support. No TLD rule found for any provider (searched).

- SES read (Markdown copies `…/dg/*.md`): IAM SMTP creds per region, email-smtp.<region>.
  amazonaws.com, STARTTLS 25/587/2587 or TLS Wrapper 465/2465; Mail Manager SMTP "(recommended)"
  but extra charges; sandbox: only verified recipients, 200/24h, 1/s; production access review,
  "initial response ... within 96 hours"; Easy DKIM 3 CNAMEs; custom MAIL FROM subdomain MX + TXT
  SPF; up to 72 h; pricing: Essentials default for new accounts $0.16/1,000, a la carte
  $0.10/1,000; Free Tier up to $200 credits (6-month free plan); quota hit => rejected;
  bounce >=5% review, >=10% may pause; complaint >=0.1% review, >=0.5% may pause; account-level
  suppression stays until removed; global suppression up to 14 days. No Supabase integration found.

- Google (support.google.com/a/answer/81126 and FAQ 14229414) and Yahoo (senders.yahooinc.com
  best-practices and faqs) read. All senders: SPF or DKIM, PTR, TLS, spam < 0.3%. Bulk (Google:
  ~5,000/day to personal Gmail, permanent once reached; Yahoo: no threshold given): SPF and DKIM,
  DMARC p=none ok, alignment, one-click unsubscribe for marketing only (transactional excluded).
- Supabase custom domain is a paid add-on, $10/month, paid plan only.

- `docs/evidence/email-sending.md` written: §1 Supabase, §2 Resend, §3 Postmark, §4 SES, §5 Google
  and Yahoo, §6 owner checklist, §7 comparison + arithmetic, conflicts, Not found, Could not be
  read. No recommendation in the file. No machine paths.

## Status

- Complete. Final message sent to the coordinator with the recommendation (in the message only).

