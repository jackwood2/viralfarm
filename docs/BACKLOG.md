# Backlog: things decided or noticed, not yet done

One line each, with where it comes from. Nothing here is a requirement until it has a row in
`docs/REQUIREMENTS.md`; where a row already exists it is named. Kept by the Orchestrator
session; anyone may add a line. Last updated 2026-12-05.

## Before invited people are let in (Stripe in test mode)

- The full verification pass over the work of 2026-12-05, and a fix round for what it finds
  (`docs/verification/day3-2026-12-05.md` when written).
- A request the provider's safety checks decline leaves a project stuck: the Agent SDK retries on
  a model our price table does not hold and the billing proxy refuses it; the creator is told
  "something went wrong" (`docs/evidence/model-differences.md`; being reproduced by the Verifier).
- The web app on a public address at `clipwell.art` (taken by another person; `docs/COORDINATION.md`).
- The worker and scheduler on Fly.io switched from the stand-in agent to real mode, when the
  verification pass is finished and Yesh says so (they are up in stand-in mode).
- ~~Sign-up and password emails proven with a real inbox~~ DONE 2026-12-05 with an address
  outside the Supabase team: the sign-up email arrived in the main inbox, shown as "Clipwell",
  and its link confirmed the account; the password-reset email arrived but **in spam**.
- ~~**The password-reset email lands in spam (Gmail), and both links end on `localhost`.**~~ DONE 2026-12-05 (Jack): Site URL and redirects on `https://clipwell.art`, both templates link to `clipwell.art/auth/callback` with the token hash, short wording; Jack's test after the change: emails arrive and links work. Was: The
  domain's records are in place (checked 2026-12-05: DKIM, SPF on the sending sub-name, DMARC
  `p=none`), so it is not a missing record. To do: (1) Supabase's Site URL and Redirect URLs set
  to the public address (the Vercel task); (2) the email templates changed so the link goes to
  OUR address (`https://clipwell.art/auth/...` with the token form, which the web app's callback
  already handles: `docs/handover/web-app.md`) instead of a link on Supabase's address: a link
  whose address matches the sender's domain is treated better, and it removes the hop through
  another site; (3) the wording of the reset email reviewed; (4) test again from a fresh address,
  to Gmail and to one other provider. A new sending domain also has no reputation yet.
- The visible name "Clipwell" on the web pages and in emails (decision 130).
- The landing page promises a free plan ("Free to start", "£0", "Make your first videos for
  free") and shows pounds: nothing free exists yet and prices are in US dollars. Correct the
  wording, or switch the free allowance on with real numbers (decision 134: later).
- One real paid video through the deployed system, and the failure suite in its reduced form
  against it (`REQ-TECH-93`).

## Before real customers pay real money

- Prices DECIDED as a starting position (decision 137): 2.5 times cost; plans USD 9 / 29 / 99 with
  9,000 / 32,000 / 120,000 credits; carry-over two months' worth; 5,000 kept after a plan ends; a
  pack of 10,000 credits for USD 10; 4,000 free credits for the first 20 accounts. STILL TO DO:
  five real videos to confirm the costs behind them (Yesh to state the spending limit; after the
  verification pass, which is using the graphics card); the Stripe set-up script made to create
  the whole list of plans and run in test mode; the settings changed on Vercel and Fly.io; the
  web app showing the three plans by name; the render and command second prices set from Modal's
  rates (`REQ-TECH-80`).
- ~~A paid ElevenLabs plan~~ DONE: the account is on the Creator plan (decision 136).
- The Anthropic key for production: a higher limit on the present one, or its own.
- Tax: the questions for a qualified adviser in `docs/evidence/tax-on-sales.md` section 6.3;
  then, if tax is to be collected, a requirement and the work (`automatic_tax` on the payment
  page, the product tax code, prices shown with or without tax).
- Stripe live: Stripe's approval of the account; `lib/payments` allowed to accept a live key;
  products and prices created in live mode by the set-up script; the notice address registered
  for the public address (decision 129).
- Terms of service, privacy and refund pages, and the contact details a UK business must show on
  its site (to be confirmed with an adviser).
- DECIDED (138): the team account `clipwell82@gmail.com` opens the team's page and receives
  alerts. To do: `TEAM_MEMBERS` set on Vercel; the account signed up on the live site; **alerts
  delivered by email** (today they go only to a web address meant for a chat channel: build a
  small sender through Resend, with a requirement row first).
- An outside monitor on `/api/health` and `/api/health/system`.
- Backups of stored files (Supabase's daily backups cover the database, not the files), and one
  test restore.

## Email

- **Move sending to its own section of the domain, `auth.clipwell.art`** (Supabase recommends a
  separate sending subdomain so that spam complaints cannot hurt the main domain): add it as a
  second domain in Resend, add its records, and change the sender address in Supabase to
  `noreply@auth.clipwell.art`. No code. Today emails are sent from `noreply@clipwell.art`
  (Yesh, 2026-12-05).
- `clipwell.art` has no record for RECEIVING mail yet (checked 2026-12-05), so nothing sent to an
  address on it arrives.
- **Forwarding for `support@clipwell.art`** (postponed by Yesh, 2026-12-05; support messages live
  in the app instead, decision 131). When wanted: ImprovMX's free plan; in Netlify's DNS two MX
  records (`mx1.improvmx.com` priority 10, `mx2.improvmx.com` priority 20) and one TXT record
  (`v=spf1 include:spf.improvmx.com ~all`), each with the name `@`; then check from outside that
  all three are really published (Netlify sometimes publishes only one), and test from another
  account. Replying AS that address needs ImprovMX's paid plan and a mail program; Gmail's "send
  mail as" is being ended by Google. Full detail: `docs/evidence/email-receiving.md`. Then:
  `support@clipwell.art` then set as the business email in Stripe in
  place of the personal address, and shown again on the Stripe profile.
- Raise Supabase's emails-per-hour limit (Authentication, Rate Limits) after custom sending is on.
- The wording of the confirmation and reset emails: short, the product's name, nothing that
  describes the product (Supabase's advice on spam filters; `docs/evidence/email-sending.md`).

## To build next (rows exist)

- The creator chooses the agent's model, changeable between messages (`REQ-PROD-82`, decisions
  127, 128), with what `docs/evidence/model-differences.md` lists first: a model per project in
  the runner and the billing proxy; refusals handled; the proxy's time limits raised for slower
  models; effort set explicitly.
- A reply the provider billed when a worker died before any usage was seen: still charged only by
  a person (`docs/handover/settle-open-calls.md`).
- A request our own proxy cuts off for being stalled is charged nothing although the provider
  bills it (same file): to be judged against "absorb nothing".
- The alert for a slow model provider never fires as built (the rule, not the threshold).
- Counting what each creator stores and downloads is done; charging for it is not (`REQ-TECH-80`,
  decision 88; how it enters the price is open).
- Support messages inside the app, read on the team's page (`REQ-PROD-83`, decision 131).
- Keeping a message sent while the agent works, for when it next stops (decision 96: later).
- A scheduled job that removes the content of projects marked deleted (decisions 97, 101).
- The one-hour prompt cache or a keep-alive during long renders (a setting exists, off; decide
  after more real videos).
- "Look at the final before delivering" in the agent's instructions (the first video's delivery
  message claimed things not in the film): Yesh leads video quality.

## After going live

- The agent's own program into the project's container (`REQ-TECH-81` to `88`, decisions 90, 124):
  on the running product, reversible by a setting, nothing lost.
- Retire the old design's code (`lib/ledger`, `lib/jobs`, `lib/pipeline`, `lib/agent`) and move its
  rows to section 9.
- Posting to social accounts and scheduling (decision 91).
- Compare our records with each provider's own figures (`REQ-TECH-78`).
- Rename "gateway" to "Anthropic billing proxy" in the code.
- Upgrade the test runner (vitest 5: six audit warnings, all from it).
- Google sign-in (`docs/setup/google-sign-in.md`).
- ~~`docs/DEPLOYMENT.md` brought up to date.~~ DONE 2026-12-05 (Jack, pull request #1).

## Noticed, small

- The Fly.io image carries test helpers because the stand-in mode needs them: a real-mode image
  should not.
- About ten earlier Verifier tests assert behaviour that was changed on purpose; the running
  verification pass re-judges them.
- `tests/req-tech-60.spec.ts` (the old design's end-to-end run) takes more than six minutes here.
