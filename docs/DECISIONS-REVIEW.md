# DECISIONS-REVIEW: the decisions made without Yesh, checked against "is this right for production?"

Written 2026-12-05 by a reviewer agent for Yesh (decision 105 in `docs/DECISIONS-PENDING.md`). Read-only review:
nothing in the code, the tests or the requirements was changed.

## How to read this

- Every entry is a decision that the Orchestrator agent or an Implementer agent made by itself, or a thing production
  needs where nobody decided anything (a "gap").
- Each entry ends with a **verdict**:
  - **KEEP**: right for production as it is.
  - **CHANGE**: wrong or weak; the entry says to what, how much work, and what breaks if it is left.
  - **OWNER MUST CHOOSE**: a product or money choice only Yesh can make; the options, their cost, and a recommendation.
  - **NEEDS A VALUE**: a setting with a test value and no product value; how to find the right one.
- And a **risk if left as it is**: high, medium or low.
- "Credits" are the customer's credits. "The worker program" is the always-on program that takes projects from the
  queue and runs the agent. "The billing proxy" (in the code: the gateway) is our program that every request to
  Anthropic's model passes through, which measures and charges each one. "A container" is a sealed, throw-away
  computer in which a render or the agent's commands run.

## Summary of every entry, by risk

64 entries: 19 KEEP, 27 CHANGE, 12 OWNER MUST CHOOSE, 6 NEEDS A VALUE (an entry is counted under its main
verdict; several KEEP entries also ask for a small change). Twelve entries are gaps where nothing had been decided:
R-35 to R-47 except R-40.

| Id | Area | In one line | Verdict | Risk |
|---|---|---|---|---|
| R-13 | Money | All prices are test values; nothing checks plan, pack and credit settings agree | OWNER MUST CHOOSE (+ a check) | high |
| R-35 | Operations | No host chosen for the worker program and the scheduler; how many workers is undecided | OWNER MUST CHOOSE | high |
| R-36 | Operations | Nothing starts the scheduler: alerts, pending charges and expiries silently stop | CHANGE | high |
| R-37 | Operations | Alerts go nowhere; new kinds arrive as "An alert was raised." with no project or creator | OWNER MUST CHOOSE (+ change) | high |
| R-38 | Operations | No backups at all (Supabase free plan); files are never in database backups | OWNER MUST CHOOSE | high |
| R-39 | Operations | Free plan pauses after 7 idle days, 50 MB per file; sign-up emails reach only the team | CHANGE | high |
| R-42 | Operations | Nothing watches whether the worker is alive; the health report cannot be read | CHANGE | high |
| R-47 | Recovery | The suite proving "nothing that crashes takes the rest down" is not built | CHANGE | high |
| R-1 | Money | Length of a paid block of machine time has no value | NEEDS A VALUE | medium |
| R-4 | Money | A container stopped by the provider is charged; refund only by a person | KEEP (if alerts are read) | medium |
| R-5 | Money | Voice retried after an unknown outcome, charged each time (against decision 99) | CHANGE | medium |
| R-8 | Recovery | Worker waits 20 s at a stop; many hosts kill after 10 s: each deploy can double-charge | CHANGE | medium |
| R-11 | Money | Plan credits spent before bought ones, now wrong after decision 102; refunds can be trimmed | CHANGE | medium |
| R-12 | Money | No limit on requests in flight per creator; reply size unbounded when unset | CHANGE | medium |
| R-14 | Money | Rollover cap and low-credit warning have test values; the warning comes too late | NEEDS A VALUE | medium |
| R-16 | Money | Our copy of Anthropic's prices is never compared with Anthropic's bill | CHANGE | medium |
| R-17 | Payments | A duplicate subscription is cancelled but its charge refunded only by hand | OWNER MUST CHOOSE | medium |
| R-18 | Payments | Refunds and disputes only raise an alert; the credits stay with the creator | OWNER MUST CHOOSE | medium |
| R-20 | Payments | Plan credits keyed by calendar month; a transient Stripe error can lose a paid month | CHANGE | medium |
| R-22 | Payments | The receiver follows Stripe's guidance, but no notice signed by Stripe was ever checked | KEEP (verify first) | medium |
| R-25 | Payments | Grants need an exact amount; dashboard settings and tax undecided | KEEP (+ owner on tax) | medium |
| R-28 | Recovery | Database calls have no time limits; the pooler's certificate is not checked | CHANGE | medium |
| R-30 | Recovery | Modal lease renewals fail silently; slot and container leases agree only by luck | KEEP (+ small change) | medium |
| R-33 | Recovery | One creator can slow or block every other creator (renders, turns, requests) | CHANGE | medium |
| R-34 | Recovery | A killed worker's agent program used to keep spending; fix not verified | KEEP (verify) | medium |
| R-40 | Operations | A busy 60-second video can be 130 to 225 MB, over the 50 MB limit, after it was paid | OWNER MUST CHOOSE | medium |
| R-41 | Operations | No written deploy; database changes applied by hand with scripts not kept | CHANGE | medium |
| R-43 | Operations | Secrets in environment variables with no procedure for changing them | CHANGE | medium |
| R-45 | Operations | `docs/DEPLOYMENT.md` describes a system that no longer exists | CHANGE | medium |
| R-46 | Data | No account deletion; no retention period; the law asks for erasure within a month | OWNER MUST CHOOSE | medium |
| R-48 | Money | A long final can be charged 30 minutes and never finish | CHANGE | medium |
| R-54 | Security | Our own graphics card exposes the whole driver to film code | OWNER MUST CHOOSE | medium |
| R-63 | Legal | No licence; ownership of the engine and repository undecided | OWNER MUST CHOOSE | medium |
| R-2 | Money | Two different rules for how long a container runs unconfirmed | CHANGE | low |
| R-3 | Money | A container that never starts is free (good); a stale image still costs a block | KEEP (+ small change) | low |
| R-6 | Money | A model request cut before its usage figure is free to the customer; a dropped stream is paid twice | CHANGE | low |
| R-7 | Money | A turn handed over at a normal stop is recorded as "crashed" | CHANGE | low |
| R-9 | Money | A message refused as "busy" is still screened and charged | CHANGE | low |
| R-10 | Money | Re-make reuses a paid final (good); a stop just after the final hides the video | KEEP (+ small change) | low |
| R-15 | Money | Storage and data transfer counted, not charged | OWNER MUST CHOOSE | low |
| R-19 | Payments | Failed renewal handled; Stripe's retry and final-action settings not chosen | KEEP | low |
| R-21 | Payments | Plan end rule (decision 102) not built | CHANGE | low |
| R-23 | Payments | Limits on payment pages and Stripe timeouts compose | KEEP | low |
| R-24 | Payments | Test mode only; live is a code change | KEEP | low |
| R-26 | Payments | One plan only (decision 103 asks for a list) | CHANGE | low |
| R-27 | Recovery | Project lease and fence are right; a worker that cannot renew keeps spending | CHANGE | low |
| R-29 | Recovery | Billing proxy time limits fine; given 2 s at a stop instead of 30; spill key unset | KEEP (+ value) | low |
| R-31 | Recovery | Command container idle limit and time limits have no value | NEEDS A VALUE | low |
| R-32 | Recovery | Paid provider calls retried at several layers | CHANGE | low |
| R-44 | Operations | No log or table retention anywhere | NEEDS A VALUE | low |
| R-49 | Security | Session cookie lives 400 days by library default; one-hour token is right | KEEP (+ change on Pro) | low |
| R-50 | Security | Google and email accounts linked by verified email | KEEP | low |
| R-51 | Security | Sign-in link can sign a visitor in as someone else | CHANGE | low |
| R-52 | Security | Origin checks and a content security policy (new, unverified) | KEEP | low |
| R-53 | Data | Media links work for whoever holds them, 5 minutes | KEEP | low |
| R-55 | Security | Modal containers: no network, no key; disk effectively unbounded | KEEP (+ small change) | low |
| R-56 | Security | The render image carries the agent's packages | CHANGE | low |
| R-57 | Security | A creator's text is fenced, not proven against injection | KEEP | low |
| R-58 | Cost | Models, turn limit and one-hour cache are test values | NEEDS A VALUE | low |
| R-59 | Cost | No limit on renders at once (Modal allows 10 cards) | NEEDS A VALUE | low |
| R-60 | Convenience | Customer-facing limits are fine; some only enforced by the web app | KEEP (+ small change) | low |
| R-61 | Convenience | A message during work is refused (Yesh's decision) | KEEP | low |
| R-62 | Loose end | The first design's code is still present and confuses the test results | CHANGE | low |
| R-64 | Loose end | The first 21 ms of the voice (decision 42) | OWNER MUST CHOOSE | low |

## The ten things to settle first

1. **Prices (R-13).** What should one credit cost the customer and cover of our costs, and how many credits does the
   plan give? *Recommendation:* measure ten real videos of the length you will sell, price so the plan covers the
   promised number of videos at a markup of at least 2.5 on provider cost, and make the program refuse settings that
   disagree.
2. **Alerts (R-37).** Who reads the alerts every day, and where should they arrive? *Recommendation:* a private chat
   channel for all alerts and email to you for payment and crash alerts; fix the alert text so each names the project
   and creator. Every "refund by hand" rule depends on this.
3. **Supabase plan and backups (R-38, R-39).** Do we move to Supabase Pro before the first paying customer?
   *Recommendation:* yes (USD 25 a month): daily backups for 7 days, no pausing, files over 50 MB; add a custom email
   sender so customers receive sign-up emails; copy stored files nightly; do one test restore.
4. **Where the programs run (R-35, R-36, R-8).** Which host runs the worker program and the scheduler?
   *Recommendation:* one managed container service that restarts them, gives a stop grace of 60 s, runs two workers
   and one scheduler; the web app on Vercel Pro.
5. **Duplicate subscriptions (R-17).** Should a customer charged twice for the plan be refunded automatically?
   *Recommendation:* yes, at once, for duplicates only; other refunds stay by hand.
6. **Refunds and disputes (R-18).** When a payment is refunded or disputed, do we take back the credits it bought?
   *Recommendation:* take back the unspent credits automatically; on a dispute, stop new paid work and cancel the
   subscription; refund early fraud warnings under USD 15.
7. **Which credits go first (R-11).** Should the credits that expire soonest be spent first, so bought credits are not
   lost after a plan ends? *Recommendation:* yes, soonest-expiring first; a refund given by the team never expires.
8. **Video file size (R-40).** May we cap the final video's bitrate (about 8 Mbps, roughly 60 MB a minute) so long
   videos fit storage and posting limits? *Recommendation:* yes, on the final file only.
9. **Machine time values (R-1, R-48).** What block of render and command time do we charge in, and may a render that
   certainly cannot finish be refused before it is charged? *Recommendation:* 30 s for renders, 10 s for commands;
   yes, refuse a final whose measured draft speed says it cannot finish.
10. **The voice rule as built (R-5).** You decided "charge, log, do not repeat by itself"; may the tool still retry
    after a clear error from ElevenLabs (busy, overloaded), where nothing was billed? *Recommendation:* yes; never
    after an unknown outcome; and fix the order of the price correction so no one is left overcharged.

## What production ready still needs

Taken from the Status column of `docs/RTM.md` and from the two latest Verifier reports
(`docs/verification/day2-2026-12-05.md`, `docs/verification/web-and-fixes-2026-12-05.md`), not from anyone's summary.
"Verified" means a Verifier re-ran the test and set the row to passing. Only the rows of the current design are listed
(sections 3.1.5 to 3.1.7, 3.2.1, 5.2 to 5.4 of `docs/REQUIREMENTS.md`); the older rows of the first design are covered
in entry R-62.

**Built and verified (passing):**
- The credit balance: exact to a millionth, one rate setting, work stops at zero, running out is a pause, the agent
  is told when credits are low (REQ-PROD-59, 60, 62, 63, 70).
- The project loop and marks on frames (REQ-PROD-65, 67); saving, resuming after a worker dies, the conversation's
  record kept in our storage, cost per project (REQ-TECH-74 to 77).
- The billing proxy for requests to Anthropic's model: measured from Anthropic's own reply, refused at zero, passes
  headers and streams through, one credential per run (REQ-TECH-70 to 73).
- The "run a command" tool: isolation and its money rules (REQ-PROD-72, REQ-TECH-79). It is off by default and its
  prices have no value.
- The web app: sign-in pages, creators kept apart, the project list, the session decides who asks, no secret in any
  page (REQ-PROD-39, 40, 73, REQ-TECH-91).
- Payments: the monthly grant of plan credits and buying extra credits (REQ-MON-12, 13), in Stripe's test mode.

**Built, not verified, or verified and failing:**
- Five pieces of work that no Verifier has seen: commit `7006735` (the web app's faults: open redirect, unbounded
  bodies, internal paths shown, the content security policy, a polling limit, the payments stall, the overdue
  creator, a normal stop of the worker), commit `ce9020a` (no automatic render refund, the card watchdog per card, a
  shared count of graphics cards, Modal's rates), commit `da71a1f` (the Modal adapter), and the uncommitted work in
  `lib/projects` (a re-make reuses a paid final). Each says "not yet verified" in its own words.
- Failing rows: REQ-PROD-38 (sign-in: the open redirect; Google sign-in never run against the real service), 57 (the
  old design's code still pays from per-channel caps), 58 (the automatic render refund; removed in `ce9020a`, not
  re-verified), 61 (the voice rule), 64 (a frozen worker's charges after its crash report appear in no report), 66
  and 68 (named tests use stand-ins for the agent and the screener), 69 and 75 (a re-make charged a paid final
  again), 74 (a message sent during work), 76 (an overdue creator's Subscribe), 77 (internal paths shown; the
  resume sweep looks at 50 projects only); REQ-MON-07 (one creator could stall every creator), 08 (no notice signed
  by Stripe itself has ever been checked), 14 (what happens when a plan ends); REQ-TECH-42 (the image scan), 90
  (no project deletion).
- Rows with code but no passing judgement: REQ-PROD-41 (emailed links: only a stand-in was tested), 71 (checks
  report to the agent), REQ-MON-06, REQ-TECH-69 (that the Agent SDK sends nothing outside the billing proxy has not
  been shown inside a network fence), 80 (every Modal cost charged), 89 (containers on Modal), 92 (one account for
  email and Google).

**Not built:**
- Deleting a project (REQ-PROD-78), the team's page to see a creator and give a refund (79), the voice rule for an
  attempt of unknown outcome (80), comparing our records with each provider's bill (REQ-TECH-78), the agent inside
  the project's container (REQ-TECH-81 to 88), the chaos suite that proves "nothing that crashes takes the rest down"
  (REQ-TECH-93).
- From the owner's decisions, not yet rows or code: plan credits trimmed to the cap when a plan ends (decision 102),
  more than one plan (103).
- Operations nobody has built or decided (entries R-35 to R-47): where the always-on programs run, how they are
  started and restarted, backups and a tested restore, where alerts go and who reads them, a custom sender for
  sign-in emails, monitoring, going live with Stripe (deliberately a code change), the Supabase plan.
- Posting to social accounts (decision 91: designed for, not built now).

---

# Part 1. Customers' money: when a customer is charged, and when credits come back

### R-1. Charging: the length of a block of machine time (renders and commands)

- **What was decided.** A render, and the container in which the agent's commands run, are charged in blocks of
  time paid before each block starts; unused time in the last block is not given back. That rule is Yesh's (decision
  70, REQ-PROD-61). The block's LENGTH is not decided: `RENDER_BLOCK_SECONDS` and `COMMAND_BLOCK_SECONDS` have no
  default (`lib/render/config.ts`, `lib/commands/config.ts`). The first real video used 60-second render blocks
  (`docs/research/first-real-video-2026-12-05.md`); the Modal measurements used 30-second render blocks and 10-second
  command blocks.
- **Who.** Rule: Yesh. Value: nobody; Implementers used test values.
- **What it means.** A customer pays for up to one block they did not use, on every render and on every command
  container. The Implementer measured on Modal: with 30-second blocks a draft render is charged 17 to 21% more than
  Modal billed us (about USD 0.0075 a draft), with 10-second command blocks about USD 0.0004 a container
  (`docs/handover/fix-render-charging.md`). On failure the block is also the most a creator can lose to a render
  stopped mid-way.
- **Alternatives.** (a) Longer blocks (Yesh first said an hour): fewer database writes, but a customer can lose up
  to an hour's price on a 3-minute render. (b) Short blocks (10 to 30 s). (c) Charge per second after the fact:
  exact, but breaks "work stops at zero" because the price is only known afterwards.
- **Good practice.** Modal itself bills by the second (`docs/evidence/provider-costs.md` section 3: "$0.000150 /
  sec" for a T4 card), so a block is our own safety margin, not something the provider forces. The smaller the
  block, the closer the customer's charge is to what we pay.
- **Verdict: NEEDS A VALUE.** Recommend 30 s for renders and 10 s for commands (what was tested). Derive it from one
  measurement: the median draft and final render time on Modal; choose a block so that the unused part of the last
  block is under about 10% of a typical render's charge. Revisit after 20 real renders.
- **Risk if left: medium.** Without a value the renderer refuses to start, so nothing can be sold; with a careless
  value (an hour) customers are overcharged visibly.

### R-2. Charging: how long a container may run while its charge is not yet confirmed

- **What was decided.** When a block's charge is slow to be written (a slow database), the container keeps running
  for a while. The render tool stops it after `maxUnpaidMs` = the larger of 15 seconds and one block; the command
  tool after the smaller of 15 seconds and half a block (`lib/render/renderer.ts`, `lib/commands/session.ts`; the
  READMEs of both). The time that runs unpaid and is then refused is paid by ViralFarm.
- **Who.** Implementers (fix round 6 and the day-2 fix round). Not put to Yesh.
- **What it means.** Money: ViralFarm can lose up to 15 seconds of a container per refused block; with render blocks
  longer than 15 s, a whole block. The two tools use different rules, and the render README says "15 s" where the
  code says "at least one block" (`docs/verification/day2-2026-12-05.md`, risk 2.3).
- **Alternatives.** Stop the container at once whenever a charge is not confirmed (wastes customer work on a slow
  database); the present bounded wait.
- **Good practice.** A bounded wait is the normal pattern (a timeout on every remote call; AWS Builders' Library,
  "Timeouts, retries and backoff with jitter"). The bound should be one number, documented once.
- **Verdict: CHANGE (small).** Use the same rule in both: the smaller of 15 seconds and half a block. About an hour
  of work plus a test. Left as is, the cost is small money for ViralFarm and a misleading README.
- **Risk if left: low.** Seconds of machine time per incident.

### R-3. Charging: a container that never started, or started and was then refused

- **What was decided.** (a) A container that cannot start (no image, Docker or Modal down) costs the customer
  nothing; an alert `container_not_started` is raised. (b) A Modal container that was created but whose set-up
  failed is billed by Modal for a few seconds; nothing is charged and no record row is written. (c) If the first
  block is refused after the container started, its start-up seconds are paid by nobody. (d) A worker image that is
  out of date (our own mistake) still costs the customer one block (`docs/verification/day2-2026-12-05.md`, F3
  note). Sources: `lib/render/README.md`, `lib/commands/README.md`, `docs/handover/fix-render-charging.md`.
- **Who.** Implementers, after Verifier faults F4 and Commands-1. Yesh was not asked; it softens "ViralFarm absorbs
  no provider cost" (REQ-PROD-58) in the customer's favour.
- **What it means.** The customer never pays for our broken machinery, except (d). ViralFarm pays seconds.
- **Alternatives.** Charge the customer whatever Modal billed (the literal reading of REQ-PROD-58): unfair, the
  customer cannot cause a start failure.
- **Good practice.** Charging only for work the customer could have caused is the usual fairness line; the cost here
  is cents.
- **Verdict: KEEP (a), (b), (c); CHANGE (d)** so that a render refused for a stale image is not charged (the render
  tool already knows the cause), and write a `container_runs` row for (b) so that the comparison with Modal's bill
  (REQ-TECH-78) does not show it as a gap. Tell Yesh this exception exists, and add one sentence to REQ-PROD-58.
- **Risk if left: low.**

### R-4. Charging: a render or command container stopped by the machine provider or our watchdog

- **What was decided.** Current rule (commit `ce9020a`, not yet verified): what ran is charged, whatever stopped it;
  the team gets an alert (`render_stopped_by_host`, `command_container_stopped_by_host`) with the creator, project,
  cause, and credits; a person may refund by hand. Before that commit an Implementer had added an automatic refund
  for renders stopped "not through the film's fault", which the Verifier showed both broke REQ-PROD-58 and misjudged
  fault in three ways (`docs/verification/web-and-fixes-2026-12-05.md`, B2 faults 2 and 3 and the driver-stall risk).
  The watchdog now blames the container whose own memory group holds the most when the machine runs short, and
  marks it "at fault" even if it stayed inside its own limit.
- **Who.** The refund: an Implementer (reversed). The current rule follows Yesh's decision 72.
- **What it means.** A customer whose render is killed because of another customer's film, or a Modal preemption,
  pays for it unless someone on the team reads the alert and refunds. That is only fair if the alert reaches a person
  (see R-37) and the team's refund page exists (REQ-PROD-79, not built).
- **Alternatives.** Automatic refund when the cause is clearly ours (Modal preemption, our host out of memory); the
  Verifier showed "clearly ours" is hard to decide on a shared card.
- **Good practice.** Keep money rules simple and reversible by a person; automate only what can be decided reliably.
- **Verdict: KEEP**, on two conditions that are not met yet: alerts delivered to a person (R-37) and a refund page
  (REQ-PROD-79). Later, an automatic refund for one unambiguous cause only (a Modal preemption reported by Modal) is
  worth adding.
- **Risk if left: medium** until alerts reach someone: then customers silently pay for our failures.

### R-5. Charging: the voice, when we do not know whether ElevenLabs made it

- **What was decided.** The voice tool charges before each attempt. A charge is returned only when it is known that
  ElevenLabs did not bill (a clear refusal, a quota error). When the outcome is unknown (connection dropped, time
  limit passed) the charge stays and an alert `voice_unconfirmed` is raised; the tool then tries again with a new
  charge, up to `VOICE_RETRIES` (2 in the test settings). Each charge is afterwards replaced by ElevenLabs' own
  `character-cost` figure, which is believed with no upper bound. The swap writes the new charge before returning
  the old one, so a creator with a low balance can stay charged the higher figure (`voice_overcharged`). ElevenLabs
  requests have no deadline of our own (`lib/voice/README.md`; `docs/verification/fix-rounds-2026-12-04.md` 4.1;
  `docs/handover/fix-round-5.md`).
- **Who.** Implementer (commit `99ebcac`), then Yesh on 2026-12-05 decided: charge, log, and do not repeat by itself
  (decisions 98 and 99, REQ-PROD-80). REQ-PROD-80 is **not built**: today the tool still retries after an unknown
  outcome, charging again. A dropped connection (`ECONNRESET`) counts as unknown on every try, so one bad network
  minute gives three charges and three alerts.
- **What it means.** A customer can pay for the same narration up to three times when the network is bad.
- **Alternatives.** As decided by Yesh (no automatic retry after an unknown outcome). Or: retry with the same request
  and settle from ElevenLabs' history afterwards.
- **Good practice.** ElevenLabs' own pages do not say whether a failed request is billed (`docs/evidence/
  elevenlabs-api.md`, "Not found"); a free regeneration "is not available in via the API" (`docs/evidence/
  provider-costs.md` 2.1), so a retry is a second bill. Retrying a request whose effect is unknown is only safe when
  the provider supports an idempotency key (AWS Builders' Library, "Making retries safe with idempotent APIs");
  ElevenLabs documents none for text-to-speech.
- **Verdict: CHANGE.** Build REQ-PROD-80 as Yesh decided: retry only after an attempt known to have failed unbilled
  (a reply with a 429, 500 or 503 status); never after an unknown outcome. Also: return first, then charge, inside one
  transaction (so the swap can never leave a creator overcharged); cap `character-cost` at, say, twice the characters
  sent, raising an alert above it; give each ElevenLabs request a deadline (60 s). About a day of work with tests.
- **Risk if left: medium.** Customers double- or triple-charged for a voice on a bad connection.

### R-6. Charging: a request to Anthropic's model whose reply we never read to the end

- **What was decided.** The billing proxy measures each request from Anthropic's reply. Three cases were decided by
  Implementers (`lib/gateway/README.md`, `lib/credits/README.md`): (a) our client (the Agent SDK) disconnects: the
  proxy reads the reply to its end anyway and charges in full; (b) the reply is cut off before any usage figure
  arrives ("unconfirmed"): nothing is deducted, the call is "abandoned" and left for the team to settle by hand
  (`settleModelCallByHand`), with an alert after 90 minutes (`OPEN_MODEL_CALL_ALERT_MINUTES`); (c) the Agent SDK
  re-sends a request whose streamed reply was cut, so the customer is charged twice for one answer ("Known limit ...
  Nothing is built against it").
- **Who.** Implementers of the billing proxy rounds; recorded as known limits, never put to Yesh as a choice.
- **What it means.** (a) and (c) follow "whatever a provider was paid is deducted" (decision 72): Anthropic does
  bill both. (b) means ViralFarm pays for every request cut before its usage figure, unless a person settles it.
- **Good practice.** Anthropic: "You're billed only for successful API calls and completed tasks. Failed requests
  aren't charged. Note: If your client disconnects or times out in the middle of a request that was on track to
  succeed, that request is still charged" (quoted in `docs/evidence/provider-costs.md` 1.1). So (a) and (c) are
  real costs. For (b), charging a measured estimate (the input tokens counted before sending, plus the output tokens
  streamed so far) is standard metering practice and is exactly what Yesh asked for in decision 85 ("the route to
  pricing a model request whose token counts were lost in a crash").
- **Verdict: CHANGE (b)**: charge an estimate from the tokens seen, marked as an estimate, and correct it from the
  provider comparison (REQ-TECH-78) when that exists. **KEEP (a) and (c)**, but reduce (c): the proxy's client
  stall limit (`clientStallMs` 120 s) and the SDK's own timeout should be set so a slow stream is not cut and re-sent
  (see R-29 and R-32). Tell Yesh about (c) in one line: "if the connection between our two programs drops, the customer pays
  twice for that one step".
- **Risk if left: low** for money at pilot scale (cents per event), **medium** at volume.

### R-7. A turn handed over at a normal stop of the worker is recorded as "crashed"

- **What was decided.** When the worker program is stopped normally (a deploy), each running turn goes on to its
  next save point and is handed to another worker, with nothing lost or charged twice. The turn is written with
  outcome `crashed`, because the database's list of outcomes has no other value for "ended without a result", with
  an internal note "handed over" and no alert (`lib/projects/worker.ts`, `handOver`; `docs/handover/
  fix-web-payments.md`).
- **Who.** Implementer (commit `7006735`, not yet verified), to avoid a database migration.
- **What it means.** Every deploy adds false crashes to the team's crash list, the numbers a refund decision rests
  on (REQ-PROD-79) and the crash rate the health report shows (REQ-TECH-61). A person refunding "crashes" would
  refund work that lost nothing.
- **Alternatives.** Add an outcome `handed_over` (one migration that widens a check constraint).
- **Good practice.** Monitoring should tell "what's broken" from normal operation (Google SRE book, "Monitoring
  Distributed Systems": "Every page should be actionable").
- **Verdict: CHANGE (small):** add the outcome `handed_over`; about two hours with the test.
- **Risk if left: low** (reporting, not money), but it misleads exactly the refund decisions.

### R-8. The worker's stop grace period against the host's own stop timeout

- **What was decided.** On a normal stop the worker waits `WORKER_STOP_GRACE_MS` (default 20,000 ms) for running
  turns to reach a save point, then closes the billing proxy with 2 more seconds, then exits
  (`tools/worker/run-worker.ts`). A turn that does not reach a save point in time is taken up by the next worker after
  its lease runs out, recorded as crashed, and the work after its last save is done and charged again (allowed by
  decision 72).
- **Who.** Implementer (commit `7006735`). The value 20 s is not a product value. Where the worker will run, and
  therefore how long that host waits before killing it, is not decided.
- **What it means.** If the host kills the worker before 22 seconds, every deploy turns every running turn into a
  charged crash. Hosts' defaults: Kubernetes "The default `terminationGracePeriodSeconds` setting is 30 seconds"
  (kubernetes.io, Pod termination); Google Cloud Run gives "a 10 second period before the actual shutdown"
  (Cloud Run container contract); `docker stop` waits 10 seconds by default (Docker's own documentation; not
  fetched in this review). The billing proxy's own README asks for "at least 30 s before killing the process".
  A turn can also be in the middle of a long model reply or a render for minutes, so 20 s often will not reach a
  save point at all.
- **Good practice.** Graceful shutdown means stop taking work, finish or hand over what is running, then exit,
  inside the host's grace period (Kubernetes Pod termination page).
- **Verdict: CHANGE (configuration, small):** when the host is chosen, set its stop timeout to at least
  `WORKER_STOP_GRACE_MS` + 10 s (for example 60 s and a 45 s grace), and write it in `docs/DEPLOYMENT.md`. Measure
  how often a turn reaches a save point within the grace on real work. Deploy at quiet times until the chaos suite
  (REQ-TECH-93) shows deploys charge nothing twice.
- **Risk if left: medium.** Each deploy could double-charge every running customer.

### R-9. Screening: a message that is refused is still screened and charged

- **What was decided.** Yesh decided screening is charged, even when the idea is refused (decision 73). An
  Implementer's ordering means: a creator who sends from two tabs at once gets both messages screened and charged,
  and then one is refused as "busy" (409) (`docs/verification/web-and-fixes-2026-12-05.md`, A2 risks; the
  handovers call it "a race, not a rule"). A screening that fails is retried once and both tries are charged
  (`lib/screening/README.md`).
- **What it means.** Cents per event; but the customer pays for a message the product then refuses for a reason
  that is ours (busy), not theirs.
- **Verdict: CHANGE (small):** check "the agent is busy" before screening, inside the same lock, so a busy refusal
  never costs anything. KEEP charging both tries of a retried screening (Anthropic billed both).
- **Risk if left: low.**

### R-10. Re-making an earlier version, and stopping just after the final render

- **What was decided.** (a) Re-making a version whose final video is already rendered, paid and kept now reuses that
  file and charges nothing (uncommitted fix in `lib/projects/worker.ts`, `docs/handover/
  migrations-and-projects-fixes.md`; before it, the customer paid the render twice). (b) A creator who stops the
  work just after the final render sees "stopped" and no video; the paid final is kept and given back free in the next
  turn (`docs/verification/web-and-fixes-2026-12-05.md`, C risks). (c) Stopping refunds nothing (REQ-PROD-78's
  wording, and `docs/handover/projects-web-wiring.md`).
- **Who.** Implementers; (c) is in a requirement row Yesh has seen.
- **Verdict: KEEP (a) and (c). CHANGE (b) (small):** when a stop arrives after a paid final exists, show that video
  rather than "stopped" with nothing. The customer paid for it.
- **Risk if left: low.**

### R-11. Which credits are spent first: plan credits before bought credits

- **What was decided.** Spending uses plan credits first, then the oldest purchase, then goes into deficit
  (`lib/credits`; REQ-MON-14). This order is the Orchestrator's addition to Yesh's decision 82 ("so that what expires
  soonest is used first").
- **What has changed since.** Yesh's decision 102 (2026-12-05): when a plan ends, the creator keeps up to the
  rollover cap of plan credits **with no time limit**, while bought credits still expire 12 months after purchase.
  After a plan ends, plan credits never expire and bought ones do, so "plan first" now spends the never-expiring
  credits first and lets the bought ones run out. That is against the customer, and against the reason the order was
  chosen.
- **Also.** A credit given back by the team by hand counts as a plan credit: it is subject to the rollover cap and,
  for a creator without a plan, expires at the month's turn (`docs/verification/credits-gateway-3-2026-12-04.md`).
  A refund that can be trimmed away is not a refund.
- **Good practice.** Stripe applies its own prepaid credits ("credit grants") in this order: "1. Priority ... 2.
  Expiration date: Credit grants with earlier `expires_at` timestamps apply first" (docs.stripe.com, Billing credits,
  read 2026-12-05). "Soonest to expire first" is the customer-fair rule.
- **Verdict: CHANGE (small to medium):** spend in order of expiry date, soonest first, with never-expiring credits
  last; put team refunds in their own lot that is never trimmed and never expires. A day of work in `lib/credits`
  with its tests; must be done together with decision 102's code.
- **Risk if left: medium.** Customers who cancel lose bought credits they paid for.

### R-12. How far below zero a creator's balance can go

- **What was decided.** A model request already sent can take the balance below zero; the deficit is bounded only by
  the requests in flight at that moment (REQ-PROD-62, Yesh's). The Implementers set no limit on how many requests one
  creator may have in flight, and `AGENT_MAX_OUTPUT_TOKENS`, which bounds the size of one reply, defaults to 128,000
  when unset (`lib/runner/README.md`). Several projects of one creator can each have a request in flight; screening
  calls also pass at a small positive balance.
- **What it means.** One reply of 128,000 output tokens on a large model can cost several dollars; a creator with
  1 credit left could end several dollars in deficit, which ViralFarm in practice carries until (if ever) they pay
  again.
- **Good practice.** OWASP API Security Top 10, API4:2023 "Unrestricted resource consumption": "Configure spending
  limits for all service providers/API integrations."
- **Verdict: CHANGE (small):** make `AGENT_MAX_OUTPUT_TOKENS` required in production (the studio already refuses
  to start without it) and limit each creator to a small number of model requests in flight (for example 2). Both
  are settings and a counter in the billing proxy.
- **Risk if left: medium.**

### R-13. The prices: what a credit covers, what it costs, and whether the settings agree

- **What was decided.** All prices are settings with test values only (`web/local.settings.env`, "TEST VALUES ONLY,
  none is a product decision"): one credit covers USD 0.0005 of provider cost (`CREDIT_COVERS_USD_MICROS` 500) and
  sells for USD 0.001 (`CREDITS_PER_USD` 1,000), a markup of two; the plan gives 20,000 credits a month for USD 19
  (which is 19,000 credits at 1,000 a dollar); the test pack gives 10,000 credits for USD 10. Nothing checks these
  settings against each other (`docs/verification/day2-2026-12-05.md`, section 4 risks).
- **What it means.** At the test values a plan covers USD 10 of provider cost for USD 19 paid. The first real
  21.6-second video cost us USD 0.80 (`docs/research/first-real-video-2026-12-05.md`), so a plan buys about twelve
  such videos. Out of the USD 9 margin come: Stripe's fee and Billing fee (about USD 0.98 a month on USD 19, quoted
  in `docs/evidence/provider-costs.md` section 7), taxes providers add, fixed monthly plans (Supabase Pro USD 25,
  Vercel Pro USD 20, ElevenLabs' paid plan USD 22: an ElevenLabs paid plan is needed, the free plan is
  "non-commercial"), disputes (USD 15 each, lost or won), and the costs not yet charged (storage, data transfer,
  R-15).
- **Verdict: OWNER MUST CHOOSE** the numbers; **CHANGE** (small): the program should refuse to start when the
  settings disagree (plan credits not equal to price times credits per dollar, a pack priced below the plan's rate)
  unless an explicit "promotion" flag says so. Recommendation for the first numbers: measure ten real videos of the
  intended length, take the 80th percentile cost, and set the plan so a creator gets the number of videos the sales
  page promises with a markup of at least 2.5 on provider cost (to cover the fees and fixed costs above at a few
  dozen customers).
- **Risk if left: high.** Wrong prices lose money on every sale, and nothing warns.

### R-14. The values still open in the credit rules: rollover cap, low-credit warning, reference limits

- **What was decided.** Settings with only test values: `ROLLOVER_CAP_CREDITS` 5,000 (Claude had recommended one
  month of plan credits, decision 84); `LOW_CREDITS_THRESHOLD` 20 (the balance below which the agent is told to stop
  quickly); `REFERENCE_MAX_COUNT` 5 and `REFERENCE_MAX_PIXELS` 1,000,000 (pictures a creator may attach).
- **What it means.** At the test rate, 20 credits cover USD 0.01, much less than one step of the agent (one model
  request on a large model is often USD 0.02 to 0.10), so the warning arrives after the money is already gone and
  the creator ends with no video and a deficit.
- **Verdict: NEEDS A VALUE.** Rollover cap: Yesh's choice; recommend one month's plan credits (what ElevenLabs does
  for its own rollover, `docs/evidence/elevenlabs-credits.md` section 1). Low-credit threshold: derive from the
  measured cost of the agent's last three steps before it can stop well (save, show what it has): from the first
  video's record, about USD 0.25, i.e. 500 credits at the test rate; express it as a dollar amount converted at the
  current rate so it stays right when prices change. References: 5 and 1 megapixel are reasonable; keep.
- **Risk if left: medium** (the low-credit value), low (the others).

### R-15. Storage and data transfer are counted per creator but not charged

- **What was decided.** Yesh decided every Modal cost, data transfer included, is charged to the customer
  (decision 88, REQ-TECH-80). Storage and data sent through signed links are now counted per creator
  (`project_media_links`, `project_files`), but nothing is charged, and a link fetched many times counts once. How
  they "enter the price" is open (HANDOFF, "Open with Yesh"). Deleted projects' files go on being stored and paid
  for while real deletion is switched off (REQ-PROD-78).
- **What it means.** Today ViralFarm pays storage and transfer. The repository's own worked example puts both at
  under USD 0.02 per video per month at the providers' marginal prices (`docs/evidence/provider-costs.md` section 7,
  rows 7 to 9), and zero while inside the plans' allowances.
- **Alternatives.** (a) Fold them into the credit rate (simplest; no new charge kind). (b) Charge storage per GB-month
  and transfer per GB as their own entries (exact; more to build and explain). (c) Charge nothing until volume
  makes it matter.
- **Verdict: OWNER MUST CHOOSE.** Recommend (a): raise the markup by a few percent and keep counting, so that the
  comparison with the providers' bills (REQ-TECH-78) shows whether the allowance holds; revisit at 100 customers.
- **Risk if left: low** at pilot scale.

### R-16. Our own copy of Anthropic's prices, and nothing compares it with Anthropic's bill

- **What was decided.** The billing proxy prices each request from a price table in our code (`lib/agent/prices.ts`
  and `lib/gateway/usage.ts`), including cache writes, long-prompt tiers, web searches and the US-only multiplier;
  an unknown kind of usage is charged a "floor" and raised. Comparing our records with each provider's own figures
  (Yesh's decision 85, REQ-TECH-78) is **not built**. The old design's 2% "token count margin" was a guess
  (decision 61) and belongs to code that is to be retired.
- **What it means.** A price change by Anthropic, or a missed charge, is seen only when the invoice arrives, if
  someone compares by hand.
- **Good practice.** Anthropic offers a Usage and Cost report for programs (`docs/evidence/provider-costs.md` 1.3);
  ElevenLabs a usage endpoint; Modal per-container figures (used by `tools/modal/costs.mjs`). A daily comparison
  with a tolerance and an alert is what decision 85 asks for.
- **Verdict: CHANGE (medium):** build REQ-TECH-78 in its smallest form before taking real money: a daily job that
  sums our charges per provider and the provider's reported total for the day, and alerts on a difference over 2%.
  Two to three days of work. Until then, compare by hand weekly.
- **Risk if left: medium.**

---

# Part 2. Payments through Stripe

Sources for this part: Stripe's own pages, read 2026-12-05 (docs.stripe.com: Webhooks; Idempotent requests; Limit
customers to one subscription; Smart Retries; Subscription webhooks; Refunds; Cancel subscriptions; How disputes work;
Card testing; Billing credits). Quotes below are from those pages.

### R-17. A second subscription for one creator: which one is kept, and no automatic refund

- **What was decided.** Before opening a plan page, our code expires the creator's other open plan pages, and refuses
  a creator who already has a live or overdue subscription. If a second subscription exists anyway (a race, one made
  in Stripe's dashboard), the receiver of Stripe's notices keeps one (good standing first, then the OLDEST) and
  cancels the others at Stripe at once, with no proration and no final invoice. A cancelled duplicate's paid invoice
  grants nothing and raises `payment_duplicate_subscription_paid` "for a refund by hand: no refund is made
  automatically" (`lib/payments/README.md`). If Stripe refuses to cancel, every notice for that creator fails with
  500 and no alert row says why until Stripe's retries succeed.
- **Who.** Implementer (day-2 fix round). "Refunds by hand for the pilot" is Yesh's (decision 92); applying it to a
  duplicate charge that the customer never meant to make was not put to him.
- **What it means.** "The customer never pays twice" depends on a person reading an alert and refunding. "Oldest
  first" can keep a subscription that is already set to end and cancel the one just paid
  (`docs/verification/web-and-fixes-2026-12-05.md`, B1 risks).
- **Good practice.** Stripe offers a setting for exactly this: "You can redirect customers that already have an
  active subscription to the customer portal ... This redirection works with Checkout" and counts `Active`,
  `PastDue`, `Unpaid`, `Paused` as active (Stripe, "Limit customers to one subscription"). Stripe's refund call takes
  a reason `duplicate`, and every POST takes an idempotency key ("Retries with the same key return the saved
  response"), so an automatic refund can be made safe to repeat (keyed by the duplicate's invoice id).
- **Verdict: OWNER MUST CHOOSE** whether a duplicate's charge is refunded automatically. **Recommendation: yes,**
  automatically and at once, with reason `duplicate` and the invoice id as idempotency key, plus an alert saying it
  was done. Refunds for any other reason stay by hand. Also **CHANGE (small):** keep the subscription NOT set to end
  over an older one that is ending, and turn on Stripe's "limit customers to one subscription" setting as a second
  guard. About a day with tests in Stripe's test mode.
- **Risk if left: medium.** Double charges that last until a person notices, and the chargebacks that follow.

### R-18. Refunds and disputes: an alert only; the credits stay with the creator

- **What was decided.** `charge.refunded` and `charge.dispute.created` are recorded and raised; nothing is taken back
  (decision 92: "Refunds and disputes by hand for the pilot"). The credits bought with a refunded or disputed payment
  stay on the balance until the team acts; Stripe's dispute fee falls on ViralFarm
  (`docs/verification/day2-2026-12-05.md`, section 4 risks).
- **Who.** Yesh for the pilot; how it should work afterwards is undecided.
- **What it means.** A refund given in Stripe's dashboard leaves the creator with both the money and the credits. A
  dispute takes the money and a fee at once, and the creator keeps spending the credits; the subscription goes on
  charging.
- **Good practice (Stripe).** "Refunding a payment doesn't restore billing credit grants" (so taking credits back is
  ours to do). Disputes: Stripe "Debits the disputed amount, plus a dispute fee"; "you have a limited time to respond
  to the card issuer: usually 7-21 days"; "the only way to overturn it is to submit evidence"; "When a customer
  disputes a charge for a subscription, the subscription continues to cycle ... You can change this behavior in the
  Dashboard to cancel subscriptions instead." Early fraud warnings: "refunding EFWs is most worthwhile on charges at
  or below your dispute fee."
- **Verdict: OWNER MUST CHOOSE.** Recommendation: (1) on a refund, remove automatically the credits that payment
  granted, as far as unspent, leaving a deficit for the rest (the deficit rule already exists); (2) on a dispute,
  stop new paid work for that creator, set Stripe's dashboard to cancel the subscription on a dispute, and alert with
  the response deadline; (3) refund early fraud warnings automatically for payments under the dispute fee (USD 15),
  which covers the USD 10 pack. Two to three days.
- **Risk if left: medium** at pilot scale (a person can act), **high** once there are more customers than a person
  reads daily.

### R-19. A failed renewal

- **What was decided.** `invoice.payment_failed` is recorded and raised; the creator's plan stops counting as active
  (only `active` and `trialing` count), so they cannot buy credit packs and no new month's credits are granted; credits
  already held stay spendable. A creator in `past_due`, `unpaid`, `incomplete` or `paused` who presses Subscribe is
  sent to Stripe's portal to pay (commit `7006735`, not yet verified). What Stripe does after its retries (cancel,
  mark unpaid, leave past due) is a dashboard setting nobody has chosen.
- **Good practice (Stripe).** "For new Stripe accounts, Stripe enables Smart Retries by default and configures it for
  up to 8 retries within 2 weeks"; "When a subscription changes to `canceled` or `unpaid`, revoke access"; "Smart
  Retries ... don't retry the initial payment while the subscription is `incomplete`."
- **Verdict: KEEP** the code's behaviour. **NEEDS A VALUE** (a dashboard setting): recommend Smart Retries on, and
  "cancel the subscription" after the last retry, so that the plan-end rule (R-21) applies cleanly; turn on Stripe's
  emails to the customer about failed payments.
- **Risk if left: low.**

### R-20. Plan credits are granted per calendar month; a payment that does not fit is only raised

- **What was decided.** A paid plan invoice grants the month that contains its period's start, in UTC
  (`startBillingMonth`). A payment for a month already started (cancelling and subscribing again in the same calendar
  month), or for an earlier month than one already started (a late notice), grants nothing and is raised for a
  refund by hand. A momentary "not found" from Stripe while handling a notice marks the notice handled and only raised,
  so that paid invoice is never acted on again (`docs/verification/day2-2026-12-05.md`, section 4 risks).
- **Who.** Implementer (payments round); the idea of tying the month to the plan's payment is Claude's proposal that
  Yesh accepted in decision 84.
- **What it means.** A customer who cancels and resubscribes in the same month pays USD 19 and gets no credits until a
  person intervenes. A transient Stripe error can lose a paid month for good.
- **Good practice (Stripe).** "After receiving `invoice.paid`, retrieve the associated subscription and confirm
  that its status is `active`"; Stripe retries a failed delivery "for up to three days with an exponential back off in
  live mode", so answering 500 to a transient error costs nothing and lets Stripe try again.
- **Verdict: CHANGE (medium).** Key each grant by the invoice (already unique) and by the subscription's own billing
  period, not by the calendar month, so every paid plan invoice grants exactly once; treat "not found" and other
  transient Stripe errors as a failure (500) so Stripe redelivers. Two days with tests in Stripe's test mode.
- **Risk if left: medium.**

### R-21. When a plan ends, plan credits are kept for ever (today)

- **What was decided.** Today nothing happens to plan credits when a plan ends: they stay spendable for ever. Yesh
  decided on 2026-12-05 (decision 102) that they are trimmed once to the rollover cap and then kept with no time limit.
  **Not built.** REQ-MON-14 is failing on it.
- **Verdict: CHANGE** to Yesh's decision; small (a call to the existing trim at `customer.subscription.deleted`, safe
  to repeat). Do it together with R-11 (spending order), because the two interact.
- **Risk if left: low** in money (at most one month's credits per cancelling customer).

### R-22. The receiver of Stripe's notices

- **What was decided.** Signature checked on the raw body with a 300-second tolerance; each event's id stored so a
  repeat does nothing; every object fetched again from Stripe so order does not matter; credits and records written
  in one transaction; 500 on any failure so Stripe delivers again; body limit 1 MiB; live-mode and Connect events
  refused (`lib/payments/README.md`).
- **Good practice (Stripe).** "Webhook endpoints might occasionally receive the same event more than once. You can
  guard against duplicated event receipts by logging the event IDs"; "Stripe doesn't guarantee the delivery of events
  in the order that they're generated"; "Stripe requires the raw body"; "Our libraries have a default tolerance of 5
  minutes". All followed. One difference: Stripe says to "quickly return a successful status code (2xx) before any
  complex logic", and our receiver lists and may cancel subscriptions at Stripe before answering.
- **Verdict: KEEP.** Before live money, two things that have never been done: receive one notice **signed by Stripe
  itself** at a registered address (every test signs locally; `docs/verification/web-and-fixes-2026-12-05.md`), and
  pay a plan, a pack, a declined card and a 3-D Secure card in a browser in test mode.
- **Risk if left: medium** until the Stripe-signed notice is seen once (a mismatch would grant nothing to anyone).

### R-23. Limits on opening payment pages, and how long payment work may take

- **What was decided.** At most `CHECKOUT_LIMIT` 10 payment pages per creator per `CHECKOUT_LIMIT_WINDOW_SECONDS` 600;
  each Stripe request 10 s, all of one piece of work 30 s, inside a per-creator claim held 60 s; a second request waits
  15 s (a notice 10 s) and is refused as busy (`lib/payments/README.md`). The claim replaced a database lock that let
  one creator stall everyone (`docs/handover/fix-web-payments.md`, not yet verified).
- **Good practice (Stripe, Card testing).** Checkout already has "rate limiters, AI models, CAPTCHA triggers"; "You
  can reduce your exposure to card testers by requiring login or session validation before they can make a payment"
  (we do: only a signed-in creator can open a page). The claim's 60 s is longer than the 30 s of work it guards, so a
  claim never runs out under live work: the timings compose.
- **Verdict: KEEP.** The values are reasonable for a product with one plan; revisit only if Stripe's shared rate
  limit is reached (each press can make up to about 14 Stripe calls).
- **Risk if left: low.**

### R-24. Test mode only; going live is a code change

- **What was decided.** The Stripe client refuses any key that is not a test key and any object marked live
  (`lib/payments/README.md`): "Going live is a code change, on purpose."
- **Verdict: KEEP.** It prevents a live key being used by accident. When going live, change it in one reviewed
  commit together with a checklist: the Stripe-signed notice (R-22), the dashboard settings (R-19, R-25), the
  duplicate rule (R-17), the refund rule (R-18), the price settings (R-13).
- **Risk if left: none** (it only blocks going live).

### R-25. Grants require an exact match; the Stripe dashboard must be set to match

- **What was decided.** A plan invoice grants only if it has exactly one line of the plan's price, quantity one, at
  exactly `PLAN_PRICE_CENTS` in `PLAN_CURRENCY`; a pack likewise. Anything else is raised and grants nothing. So the
  Stripe dashboard must allow no quantity change or plan switch in the portal, no promotion codes, and no tax, or a
  creator is charged and granted nothing (`docs/verification/day2-2026-12-05.md`, section 4 risks). No name or email
  is sent to Stripe by our code (Stripe's page collects the email itself).
- **Verdict: KEEP** the exact match (it is what stops forged or altered payments granting credits). **CHANGE (small):**
  write the required dashboard settings into `docs/DEPLOYMENT.md`. **OWNER MUST CHOOSE** whether sales tax or VAT is
  collected (Stripe Tax costs 0.5% per transaction, `docs/evidence/provider-costs.md` 5.1); if yes, the exact-match
  rule must be changed to compare the amount before tax. This review did not research tax obligations; ask an
  accountant for the country of the Stripe account (which no file states).
- **Risk if left: medium** once live: one dashboard switch changed by hand breaks every grant silently.

### R-26. One plan only

- **What was decided.** One plan price, one monthly amount, one cap, as settings. Yesh asked for a list of plans
  (decision 103); REQ-MON-07 still says "USD 19/month" while the code takes a setting.
- **Verdict: CHANGE** as Yesh decided, after writing the requirement for a change of plan in the middle of a month
  (Stripe prorates by default; our grant per invoice, R-20, must then handle a proration invoice). Medium work.
- **Risk if left: low** (a product limit, not a fault).

---

# Part 3. Recovery from failure: leases, timeouts, retries

A **lease** is a claim on a piece of work that runs out unless its holder renews it, so that work held by a program
that died is taken up by another. A **fence** is a number that goes up with each new claim and is checked on every
write, so that a holder whose lease ran out cannot overwrite the work of the next one.

### R-27. The lease on a project's turn

- **What was decided.** A worker claims a project with a lease of `PROJECT_LEASE_MS` (60,000 in the test settings; no
  default in code), renews it every third of that (20 s), and every write it makes carries the fence and a token and
  is refused if they are no longer the project's (`lib/projects/worker.ts`). A crashed worker's turn is found when the
  lease has run out and another worker next claims. A renewal that fails because the database errored is only logged;
  the turn goes on (lines 385 to 402).
- **Who.** Implementers (projects rounds); fencing was added after Verifier findings.
- **Good practice.** Kleppmann ("How to do distributed locking", 2016): a lease alone is unsafe because "the client
  that acquired the lock is paused for an extended period of time while holding the lock"; the remedy is that "the
  storage server remembers that it has already processed a write with a higher token number". Our writes are fenced:
  that part is right.
- **What is missing.** A worker that cannot renew (database unreachable for over a minute) keeps its agent working and
  spending (the billing proxy's run credential stays valid) after the lease has run out and another worker may have
  taken the project. Its results are refused by the fence, but its model requests are charged: the customer pays for
  work that is thrown away.
- **Verdict: KEEP the lease and fence; CHANGE (small):** stop the turn locally (end its run credential) when no
  renewal has succeeded for one lease length. Set `PROJECT_LEASE_MS` in production to 60 s (renewal every 20 s gives
  two misses of slack). An hour of work and a test.
- **Risk if left: low to medium** (only during database outages longer than a minute).

### R-28. Database calls have no time limits, and the connection is not checked

- **What was decided.** The shared database pool (`lib/db/service-pool.ts`) sets no connection timeout, no statement
  timeout, no wait limit for a free connection, and connects to Supabase's pooler with `rejectUnauthorized: false`
  (the server's certificate is not checked). The web app's pool has 8 connections; the worker's `WORKER_DB_POOL_MAX`
  is 16; the scheduler refuses fewer than 8. Verifiers showed: a database that accepts connections but never answers
  stalls the scheduler entirely (`docs/verification/fix-rounds-2026-12-04.md`, medium risk), and a database outage
  makes the web pages send creators to sign-in, as if signed out.
- **Who.** Implementers; noted by Verifiers as risks, never fixed.
- **Good practice.** PostgreSQL: `statement_timeout` "Abort any statement that takes more than the specified amount of
  time" and "Setting `statement_timeout` in `postgresql.conf` is not recommended because it would affect all
  sessions" (set it per role or per connection instead); `idle_in_transaction_session_timeout` "can be used to ensure
  that idle sessions do not hold locks for an unreasonable amount of time" (postgresql.org, Client Connection
  Defaults). AWS Builders' Library: every remote call needs a timeout. Supabase's free and Micro computes allow 60
  direct connections and 200 through the pooler (supabase.com, Compute and disk), which the web app, workers and
  scheduler share.
- **Verdict: CHANGE (small):** in `servicePool`, set `connectionTimeoutMillis` (5 s), a per-statement timeout (for
  example 15 s, longer for the few known slow sweeps) and `idle_in_transaction_session_timeout` (60 s) for the
  service role; verify the pooler's certificate with Supabase's CA. Count connections: web instances × 8 + workers ×
  16 + scheduler 8 must stay under 60. Half a day plus tests.
- **Risk if left: medium.** A slow database freezes everything instead of failing and recovering.

### R-29. The billing proxy's time limits and what a restart loses

- **What was decided.** The billing proxy waits up to 10 minutes of silence from Anthropic (`providerStallMs`) and 60
  minutes in all (`providerMaxMs`, "128,000 output tokens at an assumed 40 a second"); drops a client that does not
  read for 120 s (`clientStallMs`); on closing waits 30 s (`closeGraceMs`); a charge that cannot be written is kept in
  a "spill file" and charged later (retried for 15 minutes, `pendingRetryMs`). The run credentials that tie a request
  to a creator are held in memory only: "a restarted gateway forgets them". Without `spillKey` the spill file's lines
  are trusted as written (`lib/gateway/README.md`). On a normal stop the worker gives the proxy only 2 s
  (`tools/worker/run-worker.ts`), not the 30 s its README asks for.
- **Good practice.** Anthropic's TypeScript SDK: "By default requests time out after 10 minutes", "the SDK retries a
  failed request up to two times", "The SDK doesn't retry an error in a stream" (platform.claude.com, Errors and
  TypeScript SDK pages). The proxy's 10-minute stall limit matches the SDK's own.
- **Verdict: KEEP** the time limits. **CHANGE (small):** give the proxy its 30 s at a normal stop (it is inside the
  worker, so the worker's grace must cover it: see R-8); **NEEDS A VALUE:** a `spillKey` of at least 32 characters in
  production, kept with the other secrets, never rotated while the spill file holds lines.
- **Risk if left: low.** A restart already ends every turn on that worker; the turns resume from their last save.

### R-30. The leases and lifetimes of containers on Modal and of render slots

- **What was decided.** A Modal container whose starter stops renewing ends itself after `MODAL_LEASE_SECONDS` (120,
  placeholder), so an orphan lives at most about 125 s; a render slot (one of `RENDER_MAX_CONCURRENT`, counted in
  Postgres across workers) outlives a dead holder for `RENDER_SLOT_LEASE_SECONDS` (150, placeholder; longer than the
  container's, so a slot is never freed while its container may still run); a render container lives at most
  `JOB_RENDER_MAX_SECONDS` (default 3,000 s) or the render's own limits plus 10 minutes; Modal creation is retried
  twice (`MODAL_CREATE_RETRIES`); a job that exceeds its memory on Modal freezes its container, which is "billed until
  it ends" (`lib/host/README.md`; `docs/handover/modal-adapter.md`).
- **Good practice (Modal).** "Sandboxes have a default maximum lifetime of 5 minutes ... a `timeout` of up to 24
  hours"; "Sandboxes are billed at `max(request, actual)`"; "Modal Sandboxes are not subject to preemption, except in
  the case where a `gpu` requirement is specified" (modal.com, Sandboxes and Preemption guides). So a render
  container CAN be preempted (taken away) by Modal; the work is lost and paid (R-4).
- **Two hazards found by reading the code.** (1) The worker renews a Modal container's lease every 30 s and ignores a
  failed renewal (`lib/host/modal.ts`, around line 395): if Modal's own control service is slow for about 2 minutes,
  every running render and command container ends itself while the worker is alive, and the customer keeps paying
  for the blocks used (R-4). (2) The slot lease (150 s) is above the container lease (120 s + 5) only because of the
  two placeholder values; `MODAL_LEASE_SECONDS` may be set up to 3,600 and nothing checks the relation.
- **Verdict: KEEP** the values: as set, they compose (slot lease above container lease; container lifetime bounded).
  **CHANGE (small):** refuse to start when `RENDER_SLOT_LEASE_SECONDS` is not at least `MODAL_LEASE_SECONDS` + 30;
  raise an alert after two failed lease renewals in a row; end a frozen container from our side when it stops
  answering, rather than letting it run to its lifetime; confirm on Modal that the self-ending works for a frozen
  container (not measured).
- **Risk if left: low** (cents of orphan time), **medium** for the frozen-container case (up to 50 minutes billed and
  charged to a customer for a dead render).

### R-31. How long an idle command container lives, and the command time limits

- **What was decided.** `COMMAND_CONTAINER_IDLE_SECONDS`, `COMMAND_TIMEOUT_SECONDS`, `COMMAND_MAX_OUTPUT_BYTES` and
  `JOB_COMMAND_MAX_SECONDS` have no default (`lib/commands/config.ts`). Idle time until the limit is charged (as
  REQ-TECH-80 asks) and appears in no reply to the agent. Yesh named about 15 minutes for the future agent container
  (decision 90).
- **What it means.** Each turn that ran a command pays for the idle limit after its last command, unless the turn ends
  first (the container is destroyed at turn end). With 15 minutes at Modal's processor-only Sandbox rate (3x list) this
  is about 4 cents (decision 89 measured "about 4 cents more per 10 minutes" for the Sandbox premium alone).
- **Verdict: NEEDS A VALUE.** Recommend: idle 300 s (the agent thinks for seconds to a couple of minutes between
  commands, per the first video's record), command timeout 120 s, container lifetime 2 hours. Measure on ten real
  turns and adjust.
- **Risk if left: low** (the tool is off by default).

### R-32. Retries at every layer

- **What was decided.** Each part retries on its own: Anthropic's SDK twice; the Agent SDK's program re-sends a cut
  stream and retries for about 180 s when the billing proxy is down; the voice `VOICE_RETRIES` (2); screening once;
  Modal creation twice; credit writes up to 8 times on a serialisation conflict; charge writes at 100, 500 and
  2,000 ms; the Supabase store four tries; alert delivery with a doubling back-off from 30 s to 30 minutes.
- **Good practice.** AWS Builders' Library ("Timeouts, retries and backoff with jitter"): "Retries are 'selfish'",
  "our best practice is to retry at a single point in the stack", with capped backoff and jitter, and retries limited
  "locally using a token bucket". Retrying at several layers multiplies attempts (3 SDK tries × 3 voice tries is up
  to 9 provider requests).
- **Verdict: KEEP** the database-side retries (they repeat our own transaction, which is safe). **CHANGE (small)** for
  paid provider calls: retry each in one place only, and only when the provider says the request was not billed
  (Anthropic's `x-should-retry`, a 429 or 529; for the voice see R-5).
- **Risk if left: low to medium** (double charges under provider trouble).

### R-33. One creator can slow every other creator

- **What was decided.** Several limits are per creator (payment pages, page polling at 40 requests then 2 a second
  per server process), but nothing bounds per creator: running turns, renders waiting for a graphics card (a creator's
  queued renders hold the card while another's waits and times out), model requests in flight, or the billing proxy's
  shared body budget (two creators at their limit fill it and a third waits 30 s and is refused)
  (`docs/verification/web-and-fixes-2026-12-05.md` B2 risks; `docs/verification/fix-rounds-2026-12-04.md` risks).
- **Good practice.** AWS Builders' Library, "Fairness in multi-tenant systems": "Fairness means that every client in a
  multi-tenant system is provided with a single-tenant experience"; "we enforce quotas ... at a per-tenant or
  per-workload granularity". Next.js warns that "A rate limiter that keeps its counts in memory tracks each server
  instance separately" (Backend for frontend guide), so the polling limit multiplies with each web server.
- **Verdict: CHANGE (medium):** one setting per resource: turns running per creator (for example 2), renders waiting
  or running per creator (1 or 2), requests in flight per creator (R-12); renders served in turn across creators, not
  first-come. Two to three days. This is also what REQ-TECH-93 asks ("one creator's failure does not slow or stop
  another's work").
- **Risk if left: medium.**

### R-34. Leftover processes and containers after a worker dies

- **What was decided.** A killed worker used to leave the Agent SDK's program running and making charged requests
  (`docs/verification/web-and-fixes-2026-12-05.md`, A2 fault 2). Commit `7006735` (not yet verified) ties it to the
  worker through a "lifeline pipe" and sweeps leftovers by a tag. Docker containers carry an owner label and a lease
  and are swept at start; Modal containers end themselves after their lease. The sweep judges an owner by host name
  and process id, so two workers with one host name in separate process namespaces would remove each other's
  containers (day-2 report, read not run).
- **Verdict: KEEP**, once verified. **CHANGE (small):** give each worker a random id at start and use it as the owner,
  not host name and process id (containers in the cloud often share host names). The chaos suite (R-47) should kill a
  worker mid-turn and check nothing is left.
- **Risk if left: medium** until verified (a leftover agent spends a customer's credits on thrown-away work).

---

# Part 4. Operations nobody has decided

These are gaps: things production needs where no decision exists. Most are the owner's to choose; each has a
recommendation.

### R-35. Where the always-on programs run, and how many

- **What exists.** Three always-on programs: the web app (Next.js), the worker program (which also holds the billing
  proxy and the screening service), and the scheduler (alert delivery, charging model requests whose charge could not
  be written, expiring bought credits, sweeps). Today they run on Yesh's machine. Vercel cannot host the worker: its
  functions run at most "300s (5 minutes) default" to "800s max" (`docs/evidence/provider-costs.md` section 6), and
  Vercel Hobby is "for your personal or non-commercial use" only. HANDOFF lists "a host for the always-on programs"
  as item 4, with Yesh's agreement that it can wait. How many workers is stated nowhere; the fixed `SCREENING_PORT`
  4790 allows one worker per machine.
- **Good practice.** Run at least two of anything whose loss stops all customers, on separate machines, under a
  supervisor that restarts them (AWS Well-Architected, Reliability pillar); the worker is designed for it (leases,
  fences, the shared render-slot count).
- **Verdict: OWNER MUST CHOOSE** the host. Recommendation: web app on Vercel Pro (USD 20 a month, needed for commercial
  use); worker and scheduler as containers on one managed container service that restarts them and gives a stop grace
  of at least 60 s (R-8), two worker instances from the start, one scheduler (two are safe, each task takes a lock).
  Bring two or three priced options, as HANDOFF already plans.
- **Risk if left: high.** Nothing can be sold until it is decided.

### R-36. Nothing starts the scheduler

- **What exists.** `web/scripts/run.mjs` starts only the web app or the worker; the scheduler is
  `tools/ops/run-scheduler.ts`, a separate process that nothing starts (`docs/handover/web-app.md`). Without it:
  alerts are never delivered, model requests whose charge was "pending" are never charged, bought credits never
  expire, stray files are never swept. Its intervals are placeholders (`lib/ops/config.ts`: alerts every 15 s, pending
  charges every 60 s, expiries every 300 s, sweeps every 600 s).
- **Verdict: CHANGE (small):** start it with the worker in every environment, and make the worker's health check fail
  when the scheduler's heartbeat (`ops_task_runs`) is older than twice its interval. The placeholder intervals are fine
  for production: KEEP them. One more **CHANGE (small):** each tick of the scheduler waits for every task that is due
  (`lib/ops/scheduler.ts`), and a task may take up to `OPS_TASK_TIMEOUT_SECONDS` (300 s), so one slow file sweep holds
  back alert delivery (every 15 s) and the charging of pending model requests (every 60 s) for up to five minutes;
  run each task on its own timer.
- **Risk if left: high.** Silent loss of alerts and of charges.

### R-37. Alerts: where they go, who reads them, and what they say

- **What exists.** Alerts are rows in the `alerts` table, posted by the scheduler to `ALERT_WEBHOOK_URL`, which has no
  value ("no address chosen", `docs/DEPLOYMENT.md`). Who reads them is decided nowhere (decision 16 left "how the team
  is told (email, chat)" open). The delivered message is chosen from a fixed list written for the old design
  (`lib/ops/alerts.ts`): every alert kind of the current design (`project_turn_crashed`, `voice_unconfirmed`,
  `render_stopped_by_host`, `payment_duplicate_subscription_paid`, `payment_*`, `container_not_started`, and others) is
  sent as "An alert was raised." with its kind, and with no project or creator, because the payload carries only a job
  id from the old design. Payments, refunds by hand, crash refunds and the voice rule all depend on a person reading
  these.
- **Good practice.** Google SRE book, "Monitoring Distributed Systems": "Every page should be actionable";
  "Effective alerting systems have good signal and very low noise." The decision not to send the alert's detail to a
  chat service is right (OWASP Logging Cheat Sheet: no personal data or secrets in places outside your control); an id
  the team can look up is not personal data.
- **Verdict: OWNER MUST CHOOSE** the channel and the person (recommend: a private chat channel for all alerts, plus
  email to Yesh for `payment_*` and `project_turn_crashed`; a named person reads them daily, as both latest Verifier
  reports require). **CHANGE (small):** add a fixed sentence for each current alert kind and include the project id
  and the creator id (ids only) so the team can open the creator's page (REQ-PROD-79). Half a day.
- **Risk if left: high.** Every "refund by hand" rule in Parts 1 and 2 silently fails.

### R-38. Backups and restore

- **What exists.** Nothing. No document or handover mentions backups. The project is on Supabase's free plan.
- **Good practice (Supabase).** "We automatically back up all Pro, Team, and Enterprise Plan projects on a daily
  basis", Pro keeping "the last 7 days"; Free: backups "Not included"; "Database backups do not include objects you
  store via the Storage API"; "We recommend that free tier plan projects regularly export their data"
  (supabase.com, Backups). AWS Well-Architected REL09-BP04: "Data from backups is periodically recovered ... to
  verify that recovery is possible"; an anti-pattern is "Assuming that a backup exists." Google SRE: "No one really
  wants to make backups; what people really want are restores."
- **Verdict: OWNER MUST CHOOSE** the plan and the targets. Recommendation: move to Supabase Pro before the first
  paying customer (daily backups for 7 days, no pausing, 500 GB file limit); decide how much can be lost (recovery
  point: one day is acceptable for a pilot; the credit ledger can be rebuilt from Stripe for payments but not for
  usage); copy the storage bucket nightly to a second store (videos can be re-rendered from code, so code versions and
  references matter most); do one test restore into a scratch project and write the steps in `docs/DEPLOYMENT.md`.
  Point-in-time recovery (USD 100 a month for 7 days) only once usage charges are large.
- **Risk if left: high.** One bad migration or deleted table loses every customer's balance.

### R-39. The Supabase free plan's limits

- **What exists.** The real project is on the free plan. Supabase: "Free projects are paused after 1 week of
  inactivity"; "500 MB database size", "1 GB file storage", "50 MB" per file, "5 GB egress" (supabase.com, Pricing).
  Its built-in email reaches only the project's team, at 2 emails an hour (`docs/DEPLOYMENT.md`), so customers cannot
  receive sign-up confirmations or password resets until a custom sender is set.
- **Verdict: CHANGE before customers:** Supabase Pro (USD 25 a month) and a custom email sender (for example a
  transactional email service, configured in Supabase's dashboard). Also switch the two email templates to the
  `token_hash` form, as `docs/handover/web-app.md` asks, so a link opened in another browser works.
- **Risk if left: high.** Customers cannot sign up; files over 50 MB fail; the database pauses.

### R-40. The size of a video file against the 50 MB limit

- **What exists.** The encoder uses a fixed quality step (`ENCODE_QP` 23, `worker/config.mjs`) chosen so that chunks
  join exactly (decision 32, open). The size depends on the film: the first real video was 11.4 MB for 21.6 s (about
  4 Mbps); the sample film ran at 17.8 Mbps and the worker README says "about 30 Mbps" at full size, so a busy
  60-second film could be 130 to 225 MB. `VIDEO_MAX_BYTES` is 200 MB in the test settings; Supabase free refuses over
  50 MB; uploads are not resumable (Supabase recommends its resumable upload for "large files that may exceed 6MB").
  YouTube suggests about 8 Mbps for this format (`docs/verification/render-2026-12-04.md`).
- **Verdict: OWNER MUST CHOOSE** (decision 32 and 36 are still open). Recommendation: cap the bitrate (for example 8
  Mbps with a maximum rate, giving about 60 MB a minute) on the final join only, keep the exact quality step for
  chunks; move to Pro (R-39); use resumable uploads for files over 6 MB. Measure the size of ten real films first.
- **Risk if left: medium.** Long, busy videos fail at the very end, after the customer paid for the render.

### R-41. How a deploy is done without losing work, and how database changes are applied

- **What exists.** Nothing written. The pieces: the worker's normal stop (R-8), the billing proxy's grace (R-29).
  Database changes were applied to the real project by hand with throw-away scripts (dry run in a rolled-back
  transaction, then one committed transaction, a row with a checksum per file), not kept in the repository; two
  earlier migrations were edited in place after being written, so a database built from an old copy differs
  (`docs/handover/supabase-first-apply.md`, `credits-gateway-verify-4.md`).
- **Good practice.** Kubernetes and Cloud Run both stop a program with a signal and a grace period (30 s and 10 s by
  default); a deploy should replace instances one at a time so a stopping worker's turns are handed to a running one.
- **Verdict: CHANGE (small):** commit the apply script the Implementers used; never edit a migration once applied
  anywhere; write the deploy steps (migrations first, then workers one at a time, then web) in `docs/DEPLOYMENT.md`;
  make the chaos suite (R-47) include "a deploy replacing every process while work runs", as REQ-TECH-93 says.
- **Risk if left: medium.**

### R-42. Watching the system

- **What exists.** A health report (`lib/ops/health.ts`) that reads a view `service_role` cannot read, so no running
  program can call it (`docs/verification/web-and-fixes-2026-12-05.md`, C risks); no program watches whether the
  worker is alive, whether turns are stuck, how long turns take, or the error rate.
- **Good practice.** Google SRE book: "The four golden signals of monitoring are latency, traffic, errors, and
  saturation"; "Your monitoring system should address two questions: what's broken, and why?"
- **Verdict: CHANGE (small to medium):** give the health report a role that can read it, expose it on an address the
  host's health check calls, and alert on: no worker heartbeat for 2 minutes, scheduler heartbeat late, projects
  running longer than an hour, open model requests older than 90 minutes (exists), alerts undelivered. A day or two.
- **Risk if left: high.** A dead worker is noticed only when a customer complains.

### R-43. Secrets: where they live and how they are changed

- **What exists.** Keys are in a `.env` file on Yesh's machine, passed as environment variables. The web server and
  the worker both hold the Supabase service key (it bypasses every row rule) and the database address; the worker holds
  Anthropic's and ElevenLabs' keys; the web server Stripe's. Nothing says how a key is changed (rotated) or what to do
  if one leaks. Changing the billing proxy's `spillKey` while its file holds lines makes them unreadable.
- **Good practice.** OWASP Secrets Management Cheat Sheet: "Centralizing secrets storage reduces secret sprawl";
  "Enforce the principle of least privilege"; "Automated rotation must be triggered immediately upon suspected
  compromise"; "Using environment variables is therefore not recommended unless the other methods are not possible."
- **Verdict: CHANGE (small):** keep secrets in the chosen host's secret store (environment variables there are the
  usual compromise for a team this size); write a one-page procedure per key (where to make a new one, where to put it,
  in what order, how to check); give the web server a Supabase key it actually needs only if possible (today it needs
  the service key to sign links: accept, and note it).
- **Risk if left: medium.**

### R-44. Logs: what is kept, for how long

- **What exists.** Each program writes one JSON line per event to its output; the billing proxy's lines "never hold a
  key, a credential or a prompt"; a Verifier found an earlier version leaking raw errors with the creator's idea, later
  closed. Alerts sent out carry no detail. Modal keeps its logs 1 day (Starter). Nothing says where the programs' own
  logs go or for how long; the conversation record of each project "grows for ever" (`lib/projects/README.md`). No
  table has a clean-up: the scheduler's heartbeat table alone gains about 5,760 rows a day from alert delivery, and the
  Modal usage log file (`MODAL_USAGE_LOG`) is appended to for ever.
- **Good practice.** OWASP Logging Cheat Sheet: not to log "Session identification values", "Access tokens",
  "Sensitive personal data", "Database connection strings", "Encryption keys". ICO (UK GDPR storage limitation):
  "You must not keep personal data for longer than you need it"; "You need a policy setting standard retention
  periods".
- **Verdict: NEEDS A VALUE.** Recommend: program logs 30 days in the host's log service; alerts and charge records kept
  as long as the account (they are financial records); conversation records kept while the project exists, then as
  R-46 says; heartbeat rows 30 days (a scheduler task to delete older ones).
- **Risk if left: low** now, **medium** for compliance.

### R-45. The documents a deployer would follow are out of date

- **What exists.** `docs/DEPLOYMENT.md` says the web app is not built, Modal's adapter not written, no Stripe, and
  sign-in by "magic link"; its scheduler section lists only the old design's tasks. Ten modules have no README
  (`lib/agent`, `jobs`, `ledger`, `ops`, `pipeline`; `tools/worker`, `ops`, `payments`, `modal`, `storage`).
- **Verdict: CHANGE (small):** rewrite `docs/DEPLOYMENT.md` for the current design with every setting a deployment
  needs and the decisions in this review once taken; add READMEs for `tools/worker` and `tools/ops` at least.
- **Risk if left: medium.** The first real deploy will be done from wrong instructions.

### R-46. Deleting data: projects, accounts, and what the law asks

- **What exists.** Yesh decided: deleting a project marks it deleted, with real removal behind a switch that is off
  (decisions 97, 101, REQ-PROD-78; not built). Deleting an account is "the team's action for now"; no procedure exists.
  The tables refuse deletes by design (the charge records are append-only); a deleted Supabase user keeps working for
  up to an hour.
- **Good practice.** Google SRE, "Data Integrity": soft deletion first, real destruction after a delay (often 15 to 60
  days). ICO (UK GDPR, right to erasure): "You must respond to a request for erasure without undue delay and at the
  latest within one month"; backups must be put "beyond use".
- **Verdict: OWNER MUST CHOOSE** the retention period; **CHANGE (medium):** build account deletion as a team action
  that removes the person's content and personal data within a month of the request, keeping only the charge records
  without content (as REQ-PROD-78 already says for projects). Recommendation: removal 30 days after a project or
  account is deleted, by the scheduler, with the switch on in production.
- **Risk if left: medium** (legal, once a customer asks).

### R-47. The suite that proves "nothing that crashes takes the rest down"

- **What exists.** Yesh's definition of production ready (decision 104, REQ-TECH-93): every part killed, frozen or cut
  while work runs, and money, files and recovery checked afterwards. Not built; many single cases exist in separate
  test files.
- **Verdict: CHANGE (build it):** it is the one test that checks most entries of Parts 1 and 3 together. Start with
  the five cases that touch money: worker killed mid-turn, worker stopped normally mid-turn (R-7, R-8), billing proxy
  killed mid-reply (R-6), database unreachable for 90 s (R-27, R-28), a render container taken away (R-4). About a
  week for a first version.
- **Risk if left: high**, by the owner's own definition.

### R-48. A render can be paid for and still be unable to finish

- **What was decided.** `RENDER_TIMEOUT_MS` (30 minutes, placeholder, `lib/pipeline/config.ts`) is used twice: as the
  longest wait for a graphics card and again as the longest render; a probe adds 10 minutes; the container lives at
  most 3,000 s. Measured: a final of a 20 to 30-second film took 7 minutes 52 s on a graphics card
  (`docs/research/first-real-video-2026-12-05.md`), so a 60-second film needs about 16 to 24 minutes and a 90-second
  film (the longest allowed, `MAX_VIDEO_SECONDS`) about 24 to 35 minutes. In software mode a 60-second final cannot
  finish at all (about 70 minutes or more). A render stopped at its time limit is charged for every block it used.
- **Who.** Implementers; placeholders never revisited against the measurements.
- **What it means.** A customer can pay half an hour of render blocks for a long film and get nothing. A render that
  waited 25 minutes for a card has only its remaining time limit to render in.
- **Verdict: CHANGE (small).** Separate the wait limit from the render limit; refuse, before charging, a final whose
  expected time (from the draft's measured time per frame, which exists) exceeds the limit; set the limit from
  measurement (for example twice the expected time of a 90-second final on Modal's T4 card); refuse software mode for
  finals in production. Note: Yesh chose in decision 80 not to estimate a whole render's cost before it starts; a
  refusal only when a render certainly cannot finish is narrower than that, and should be put to him.
- **Risk if left: medium.**

---

# Part 5. Security and the handling of customers' data

### R-49. Sign-in sessions: how long they last and how the cookie is set

- **What was decided.** Nothing explicitly. The web app passes no cookie options to Supabase's library, so its
  default applies: the session cookie lives 400 days (`@supabase/ssr` 0.12.7's own constant), is readable by page
  scripts (not HttpOnly), and is SameSite=Lax; the Secure flag depends on the host serving HTTPS. Supabase's access
  token lasts one hour and its refresh token does not expire, so a creator stays signed in indefinitely. A user deleted
  by the team keeps working until their token ends (up to an hour), and the web app caches who a session belongs to
  for 5 minutes per process (`docs/verification/web-and-fixes-2026-12-05.md`, A1 risks).
- **Good practice.** Supabase: "Most applications should use the default expiration time of 1 hour"; time-boxed and
  inactivity timeouts are "only available on Pro Plans and up" (supabase.com, Sessions). OWASP Session Management
  Cheat Sheet: idle timeouts of "15-30 minutes for low risk applications"; an absolute timeout "between 4 and 8
  hours" (for high-value applications); "Session cookies must explicitly set `SameSite=Strict` (preferred) or
  `SameSite=Lax`." Supabase's library needs the cookie readable by page scripts for its browser client; the app
  verifies every session on the server by signature, which is what matters most.
- **Verdict: KEEP** the one-hour token and SameSite=Lax. **CHANGE (small)** once on Supabase Pro: an inactivity
  timeout of, say, 30 days and a time-box of 90 days (a creator tool, low risk; reasonable for a product people visit
  weekly); serve only over HTTPS with HSTS (added in `7006735`, not yet verified).
- **Risk if left: low.**

### R-50. One account for email and Google sign-in with the same address

- **What was decided.** REQ-TECH-92 (written by the Orchestrator, "Derived") says signing in by Google with the same
  verified email reaches the same account, "to be confirmed from [Supabase's] pages". Only the test stand-in links
  them; no test touched real Google sign-in.
- **Good practice (Supabase).** "Supabase Auth automatically links identities with the same email address to a single
  user"; "It would also be an insecure practice to automatically link an identity to a user with an unverified email
  address since that could lead to pre-account takeover attacks ... Supabase Auth will remove any other unconfirmed
  identities" (supabase.com, Identity linking). The project has email confirmation switched on
  (`docs/handover/supabase-first-apply.md`), which is what makes this safe.
- **Verdict: KEEP**, and keep email confirmation on (never switch it off for convenience). Run the check once on the
  real project when Google is set up.
- **Risk if left: low.**

### R-51. Sign-in links, the open redirect and signing someone in as someone else

- **What was decided.** Supabase's default email templates (a code checked in the same browser) were kept; a link
  opened in another browser fails (`docs/handover/web-app.md`, owner action to switch them). The Verifier found an
  open redirect after sign-in and that a sign-in link made for one account signs the visitor in as that account
  (login forgery, combining with the redirect). The redirect fix is in `7006735`, not yet verified.
- **Verdict: CHANGE (small):** after the redirect fix is verified, switch the templates to the `token_hash` form and
  make the callback refuse a link unless it was requested from the same browser, or show a "continue as
  name@example.com?" step before signing in.
- **Risk if left: low to medium.**

### R-52. Protection against requests from other sites, and the content security policy

- **What was decided.** Every route that changes something checks that the request came from our own pages (the
  Origin header), on top of SameSite=Lax cookies; one route that reads a project also signs and counts a link without
  that check. A content security policy with a fresh random value per page ("nonce") and HSTS were added in
  `7006735` (not yet verified); before that there was none.
- **Good practice.** OWASP CSRF Prevention Cheat Sheet: SameSite "does not replace a proper CSRF defense"; for the
  Origin header "verify that its value matches the target origin". Next.js: "Route Handlers are public HTTP
  endpoints" (no built-in check); for nonces "you must use dynamic rendering" (Next.js, Content Security Policy
  guide). OWASP CSP Cheat Sheet: "CSP should not be relied upon as the only defensive mechanism against XSS"; start in
  report-only mode.
- **Verdict: KEEP.** Verify `7006735`; add the Origin check to the reading route too.
- **Risk if left: low.**

### R-53. Links to videos and pictures are bearer links

- **What was decided.** A video or reference picture is served through a Supabase signed link, made after checking
  the project is the creator's, valid `MEDIA_LINK_SECONDS` (300 by default, at most 900). Whoever holds the link can
  use it until it expires (REQ-PROD-75 was reworded by the Orchestrator to say so). The content delivery network serves
  a deleted object for about a minute more. A link is counted once however often it is fetched.
- **Good practice (Supabase).** "Use a signed URL to share a file for a fixed amount of time"; one link cannot be
  revoked: "To revoke all signed URLs, rotate your project's URL signing key" (supabase.com, Storage downloads).
- **Verdict: KEEP** (five minutes is the normal compromise for media playback). Confirm in a browser that a long video
  keeps playing when the page renews the link.
- **Risk if left: low.**

### R-54. The container on our own graphics card

- **What was decided.** Renders on a machine of ours run in a container with the whole NVIDIA driver exposed (device
  files open to all, compute available), Chrome without its own sandbox (`--no-sandbox`, decision 40) because the
  hardened container blocks what it needs; a "WebGL cap" inside the page that "is NOT a bound" (one line of film code
  gets round it); a watchdog that kills a render filling the card, while 0.7 to 1 GB can still spill into the host's
  memory first (`docs/verification/web-and-fixes-2026-12-05.md`, B2; `lib/render/README.md`). Verifiers: safe "on a
  machine of our own with one job per card", "on a shared host: no".
- **Who.** Implementers, accepted in READMEs; the "accidents, not attackers" rule is Yesh's (decision 65), but it was
  made about render checks, not about escaping the container.
- **Good practice.** Docker: "By default, a container has no resource constraints" and memory exhaustion "can
  effectively bring the entire system down" (docs.docker.com, Resource constraints); gVisor "provides a strong layer of
  isolation between running applications and the host operating system" (gvisor.dev). Film code is written by our agent
  from a customer's prompt, so a customer can try to steer it.
- **Verdict: OWNER MUST CHOOSE** where production renders run. Recommendation: production renders only on Modal (its
  Sandboxes run under gVisor and each container has its own card, `docs/research/modal-probe-2026-12-04.md`); keep
  our own card for development and tests; never put two customers' renders on one card of ours.
- **Risk if left: medium** on our own machine (a hostile film could reach the driver), **low** on Modal.

### R-55. What is accepted in the containers on Modal

- **What was decided** (`lib/host/README.md`, `docs/handover/modal-adapter.md`): every command starts as the
  administrator and drops to an ordinary user itself; no system-call filter of ours; the root file system writable
  (fixed by a start-up script, about 2 s); user namespaces open inside Modal's isolation; disk "Accepted, unbounded"
  (Modal's default per-container quota is 512 GiB); a container over its memory freezes and is billed to its
  lifetime; a list of allowed network addresses is refused (the containers have no network at all). On Modal, 9 of 22
  checks of REQ-TECH-43 and 2 of 4 of REQ-TECH-42 pass. Sandboxes were chosen over Functions partly because a
  Function exposes a Modal identity token to the code inside (decision 89); Modal confirms: "Unlike Functions,
  Sandboxes and their Sidecars don't receive an identity token by default" (modal.com, OIDC integration).
- **Good practice.** Modal: "A per-container disk quota that defaults to 512 GiB ... Hitting either limit will cause
  the container's disk writes to be rejected" (modal.com, Resources). Docker's default system-call filter "disables
  around 44 system calls out of 300+" (docs.docker.com, Seccomp); on Modal the gVisor layer plays that role.
- **Verdict: KEEP** the isolation choices (no network and no key in the container is the strongest protection).
  **CHANGE (small):** ask Modal for a smaller disk when creating a Sandbox if the SDK allows it (otherwise a runaway
  film can write hundreds of GB at the customer's expense before its time limit); handle the memory freeze as in R-30.
  Rewrite REQ-TECH-43 to state per host what is enforced, as REQ-TECH-89 already asks.
- **Risk if left: low.**

### R-56. The worker image carries files a render does not need

- **What was decided.** The same image serves renders and commands and now includes the Agent SDK and the Modal
  library; REQ-TECH-42's scan for credentials fails on harmless library files ("a PEM header constant and an
  `sb_secret_` prefix"). The row is left failing.
- **Verdict: CHANGE (small):** build the render and command image without the agent's packages, so the scan is
  meaningful again and the attack surface smaller.
- **Risk if left: low.**

### R-57. Prompt injection: a creator's text reaching the agent

- **What was decided.** A creator's text is placed in a fenced block the agent's instructions tell it to treat as
  data; malformed tags pass through as typed; "Prompt injection defence is structural only; not tested (no real
  model)" (`lib/runner/README.md`). The agent has no keys and no network in its command container; its tools can
  spend the creator's own credits only.
- **Verdict: KEEP**, because the damage is bounded to the creator's own credits and project. Test with a real model
  once before launch (ask the agent, as a creator, to read other files or spend without limit).
- **Risk if left: low.**

---

# Part 6. Cost and convenience

### R-58. The models, turn limits and the prompt cache

- **What was decided.** `AGENT_MODEL` and `SCREEN_MODEL` are test values (the local settings use the smallest model;
  the first real video used a mid-size model for the agent); `AGENT_MAX_TURNS` defaults to 200 ("proposed, no row sets
  it"; 40 in the local settings, 150 in the first video); `AGENT_EFFORT` unset; the one-hour prompt cache is off. In
  the first video a render longer than 5 minutes let the 5-minute cache expire, and the next model request cost USD
  0.082 instead of about 0.009 (`docs/research/first-real-video-2026-12-05.md`).
- **Verdict: NEEDS A VALUE.** Recommend: measure ten videos with the one-hour cache on and off (renders now take
  minutes, so it probably pays); set the turn limit from the longest real turn plus half; keep the model choice with
  Yesh, as video quality "waits for Yesh's lead".
- **Risk if left: low** (cost only).

### R-59. How many renders at once

- **What was decided.** `RENDER_MAX_CONCURRENT` unset means no limit except one render per card; Modal's Starter plan
  allows 10 graphics cards at once (`docs/evidence/provider-costs.md` 3.2). `MODAL_GPU` is the cheapest card, T4.
- **Verdict: NEEDS A VALUE:** set it to 10 (or the plan's number) so renders queue instead of failing at Modal's
  limit. KEEP T4 until a render is too slow on it.
- **Risk if left: low.**

### R-60. Limits a customer can meet

- **What was decided.** A message: 8,000 characters (only the web app enforces it; `lib/projects` bounds no input's
  length). A reference picture: 10 MB, reduced to 1 megapixel, 5 per project (test values). The new-project form reads
  its whole body into memory, up to 10 MB times `REFERENCE_MAX_COUNT` plus 100 kB, and that count has no upper bound in
  that route. The film's code kept: 50 files, 256 KB each, 1 MB in all; the agent's own writes refuse files over 4,096
  bytes in a film and more than 20 files. The voice: 1,000 characters (about 60 to 70 seconds of speech). Page
  polling: 40 at once, then 2 a second.
- **Verdict: KEEP** the values (generous for 60-second videos). **CHANGE (small):** put the message limit and an upper
  bound on the reference count in `lib/projects` too, so the worker does not depend on the web app's checks; check that
  `VOICE_MAX_CHARACTERS` fits the longest video allowed (90 s needs about 1,400 characters).
- **Risk if left: low.**

### R-61. A message sent while the agent works is refused

- **What was decided.** Yesh decided on 2026-12-05 to refuse it for now (decision 96); the Orchestrator had briefly
  written the opposite into REQ-PROD-74, and REQ-PROD-74 is failing until the row and the code agree.
- **Verdict: KEEP** (Yesh's decision); reword REQ-PROD-74 to match and fix R-9 (no charge for a refused message).
- **Risk if left: low.**

---

# Part 7. The first design's code, and other loose ends

### R-62. The first design's code is still in the repository

- **What exists.** `lib/jobs`, `lib/ledger`, `lib/pipeline`, `lib/agent` (worst-case reservations, per-channel caps,
  fixed stages) were replaced by Yesh's decisions 68 to 78, but stay in the code; REQ-PROD-57 is failing because that
  code still pays from per-channel caps; many open items in the older Verifier reports (time-only checks, draft checks,
  the 2% token margin, decisions 24 to 30, 37, 44 to 58) concern only it. HANDOFF lists "retire the old design's code"
  as item 5.
- **Verdict: CHANGE:** retire it, moving its rows to section 9 of `docs/REQUIREMENTS.md` with the reason, after
  checking which parts the current renderer still imports (the render checks in `worker/` are still used). Until then
  none of the old decisions needs Yesh's time.
- **Risk if left: low** in itself, but it hides the current state from anyone reading the tests and the RTM.

### R-63. The licence of the engine and the repository

- **What exists.** No LICENSE file; the engine was extracted from Yesh's own films; the repository's remote belongs to
  Jack; a blur shader may come from an MIT-licensed project without its notice (decision 23,
  `docs/verification/engine-2026-12-04.md`).
- **Verdict: OWNER MUST CHOOSE** (Yesh and Jack), before selling: who owns the code and under what terms.
- **Risk if left: medium** (legal, not technical).

### R-64. Sound at the start of the video

- **What exists.** Decision 42: the first 21 ms of the voice are silent in some players and Apple's plays 44 ms early;
  REQ-TECH-35 fails on it alone.
- **Verdict: OWNER MUST CHOOSE**; recommend "play the whole voice 21 ms late" (nothing lost in most players, simplest).
- **Risk if left: low.**

---

## What this review could not check

- Nothing was run: no test, no program, no request to any provider. Every statement about behaviour comes from the
  code, the READMEs, the handovers and the Verifiers' reports, which were read, not re-run.
- Four pieces of work are not yet verified (commits `7006735`, `ce9020a`, `da71a1f`, and the uncommitted work in
  `lib/projects`); where an entry relies on them it says so.
- Provider pages were read on 2026-12-05 by helper agents through a summarising fetch tool; quotes are as close to the
  pages' words as that tool allows and should be checked before they go into an evidence file. Not found on the
  providers' pages: whether ElevenLabs bills a failed or timed-out request; any ElevenLabs idempotency key; how
  Anthropic bills an error that arrives in the middle of a streamed reply; Modal's default grace before stopping a
  container and the lifetime of its identity token; Stripe's recommendation for an `invoice.paid` of an earlier period
  arriving late. Docker's default stop timeout (10 s) is from general knowledge, not fetched.
- Tax obligations, the Stripe account's country, and the legal questions of R-46 and R-63 were not researched.
- Where the always-on programs will run is undecided, so every "the host's stop timeout" statement is conditional.
