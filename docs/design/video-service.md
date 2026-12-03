# Code-made video service: design

Working notes from the discussion of 2026-12-03. "video_service" is a working name for the folder, not a product name.

Each point is marked **decided** (the user said so), **proposed** (the agent's suggestion, not yet confirmed) or **open**.

## 1. What it is

A website where a customer picks a video style, types a prompt, and an agent plans the video, writes the script, generates the voice and makes the video in code, as the films in `../wierd_science/` are made (the shrink film is the example the user gave).

- **Customers** (decided): people running faceless Shorts channels, and businesses that want a code-style video to promote themselves.
- **Iterations** (decided): the customer can ask for revisions; each is paid for from their credits.
- **Guides** (decided, the user's view): each style gets a short, clean guide with clear directions (hold attention, fast pace, and so on), not the long rule set in `wierd_science`. The user's judgement is that the long rule set made quality worse.
- **Free-form or scene library** (open): the agent proposed that the agent arranges scenes from a per-style library rather than writing new three.js for every job, as the largest cost saving. The user called the cost levers good but has not chosen this as the product's shape.
- **Test of the short guide** (open, declined for now): give a fresh agent only a one-page guide and the `hamster/` engine, run a new prompt with no notes, and compare the result with the shrink film.

## 2. The parts

All proposed; the user asked for the high-level design and has not objected to any part.

| Part | What it does |
|---|---|
| Website | Sign-in, style picker, prompt, live progress, credit balance, a library of the customer's videos |
| Job queue | Each video is a job moving through stages: screen, plan, script, voice, render, check, done. A revision is a new job on the same project |
| Worker | One sandboxed container per job, holding the style's engine and short guide. The agent runs in it; headless Chrome and ffmpeg render; a text-to-speech API makes the voice. Sandboxed because the agent writes and runs code |
| Storage | Project files and finished videos, so a revision resumes from the last job |
| Usage ledger | Per stage, what the job cost us (agent tokens, voice characters, render seconds), converted to credits |
| Payments | Stripe |

## 3. Credits and charging

- **Credits follow actual usage** (decided). A request that needs more work uses more credits.
- **A hold that settles** (decided). Starting a job takes a hold (for example 20 credits for a type of video); at the end it settles to what was actually used (17 used, 3 returned).
- **Work stops when credits run out** (decided).
- **A credit is our real cost times a markup** (proposed), so every job earns the same percentage.
- **Prepaid** (proposed): a monthly plan that includes credits, plus top-ups. Not billed after the fact, since we pay for the job before knowing the card works.

Proposed rules around the stop, not yet confirmed:

1. Estimate after the cheap plan stage, and show it before the customer commits.
2. Don't start a job the balance can't cover.
3. Pause, don't kill: when credits run out the job stops at the last saved stage and resumes after a top-up.
4. If a job passes its estimate by some margin, pause and ask.

Metering (proposed): after each agent step the worker reports tokens, voice characters and render seconds; the ledger deducts credits, so the balance is live and checked between steps.

## 4. Failures

- **Refusals are refunded** (decided).
- **Crashes are designed against, not refunded** (decided): the system must be resilient to a job crashing.

How (proposed):

- Each stage saves its result when it finishes. If a worker dies, the queue gives the job to a fresh worker, which resumes from the last saved stage.
- Each stage has an ID in the ledger and is charged once; a rerun after a crash is at our cost.
- After about three failed attempts at one stage, the job stops, the credits go back automatically, and we are alerted.
- A cheap screening step reads the prompt before any hold is taken, so most refusals cost the customer nothing.

## 5. Profit margin

**The profitability calculation includes voice generation and Stripe's fees** (decided).

Cost of one video = agent tokens + voice + render compute + storage and delivery + Stripe's fee on the credits spent (+ tax and chargebacks).

- Tokens are expected to be by far the largest line. **This is a guess: no job has been measured.**
- Voice is its own ledger line: it scales with script length, not agent work.
- Stripe charges a percentage plus a fixed amount per payment, so a minimum top-up keeps the fixed part small.
- Rough guide, from memory and unchecked: software businesses aim to keep 70 to 80% of revenue after costs (charging 3 to 5 times cost); AI products often accept less.

### Cost levers (the user: "these cost levers are good")

Tokens:

- Less code written per job (a scene library per style).
- The right model per stage: the top model for plan and script, cheaper ones for screening, checks and routine edits.
- Caching: the guide and engine are the same in every job.
- A cap on look-and-fix rounds per job.
- Unused monthly credits expire.

Workers:

- Two kinds of machine: a small one for the agent stage (mostly waiting on the model), a big one only for render minutes.
- Nothing idle: workers start on a job and are billed by the second.
- Interruptible (spare-capacity) machines for renders, made safe by save-and-resume.
- Worker images built in advance with the engine, Chrome and ffmpeg.
- Draft renders (half size, low frame rate) while iterating; the full 1080 × 1920 render once, on the approved version.
- Re-render only the seconds that changed; no new voice take if the script didn't change.
- Delete intermediate frames, expire old projects, storage without download charges.
- A limit on jobs running at once per customer.

## 6. Open questions

1. What a customer would pay for one finished video (the user: "I don't know yet"). This sets the ceiling on cost per video.
2. What one video actually costs us to make. Not measured.
3. The markup, and so the price of a credit.
4. Free-form code per job or a scene library per style (section 1).
5. Which style launches first.
6. Whether the four rules around the stop (section 3) are agreed.
7. Which services run the queue, the workers and the storage.
