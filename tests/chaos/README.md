# tests/chaos: the standing chaos suite (REQ-TECH-93)

REQ-TECH-93: "No single failure takes the rest down, and everything recovers by itself." The owner, 2026-12-05: "a
failure of the worker is not gonna cause everything to crash ... chaos testing ... make sure that anything crashing
doesn't cause all hell to break loose, and that everything's able to recover." (`docs/DECISIONS-PENDING.md` 104.)

This suite makes each failure the requirement lists happen while several creators' projects are under way, alone and in
pairs, then checks the same seven things after every one. It runs on this machine and spends nothing.

## Run it

```
npx vitest run tests/req-tech-93.spec.ts                                  # the quick set: a few minutes
CHAOS_FULL=1 npx vitest run tests/req-tech-93.spec.ts                     # every scenario, alone and in pairs, several seeds
CHAOS_SCENARIO=db-restart npx vitest run tests/req-tech-93.spec.ts        # one scenario (a comma-separated list works)
CHAOS_SCENARIO=worker-kill-one CHAOS_SEED=7 npx vitest run tests/req-tech-93.spec.ts   # replay one run exactly
CHAOS_SEED_BASE=100 CHAOS_FULL=1 npx vitest run tests/req-tech-93.spec.ts # the full set with other seeds (100, 101, ...)
CHAOS_VERBOSE=1 ...                                                       # each run's timeline as it happens
```

Needs: the local Postgres (`npm run db:up`, port 54329), Docker (only the `render-*` scenarios use it, with the image
`viralfarm-worker:test`), `ffmpeg`, the web app's dependencies (`npm --prefix web install`, once). The web app is built
into `web/.next-chaos-<hash of its sources>` (the suite's own folders; built once per version of the sources; the three
newest are kept). If the sources as they are do not build (another agent in the middle of an edit), the last good build
is served and the run's log says so.

Every run prints its seed and the line that replays it. A failed run keeps its folder (`/tmp/vfchaos-<scenario>-<seed>-<id>/`:
every program's log, `logs/<program>.log`, with the suite's own `###` lines for starts, signals and exits).

Timings on the development machine (16 processors): the stack starts in about 6 s; a project goes from idea to video in
about 2 s; a run takes 20 s to 90 s (up to 4 minutes for the hang scenarios, about 10 for a Docker render scenario).
The quick set is 4 scenarios, one seed each, after a calm run (about 4 minutes in all, measured: 247 s). The full set is every scenario with `runs` seeds each (see
`scenarios.ts`).

## What is under test

Every program a separate process, as it would run in production:

| Program | What runs | Notes |
|---|---|---|
| `web` | the BUILT web app (`next start`, build folder `.next-chaos-<hash>`) | creators use it over HTTP, as their browser would: the same routes, the Origin header, the session cookies |
| `worker-a`, `worker-b` | `tools/worker/run-worker.ts` in its REAL mode (not `--dry`) | the billing proxy (lib/gateway) is inside the worker, as the code has it; the Agent SDK's program per turn; the real voice tool; the renderer: `WORKER_RENDERER=standin` (ffmpeg) or `sandbox` (Docker) |
| `scheduler` | `tools/ops/run-scheduler.ts` | with the project store, so all its tasks run; alerts delivered to the suite's own address |
| Postgres | the shared local Postgres, a database of the run's own | reached by every program through the suite's TCP proxy (`lib/dbproxy.ts`), one listener per program |
| "Supabase" | `tests/helpers/auth-standin.ts` and `tests/helpers/storage-standin.ts` at one address | the store is `PROJECT_STORE=supabase`, through a fault layer (`lib/supabase-standin.ts`) |
| Anthropic | `lib/model-standin.ts`: tools/studio's `--dry` rules (`dryReply`), streamed | can be slow, fail, hang, hang mid-stream, cut, answer nonsense; keeps what it "billed" |
| ElevenLabs | `lib/voice-standin.ts` | can be slow, fail, hang, drop after reading the request, answer nonsense; keeps what it "billed" |
| Stripe | `tests/helpers/stripe-standin.ts` behind `lib/faultproxy.ts` | can fail, be slow, hang, answer nonsense |
| Docker | real job containers, the software renderer, `viralfarm-worker:test`, named `vfchaos-<run>-...` | `render-*` scenarios only |

Every Node program is started with `bin/preload.mjs`:
- a **network guard**: a socket to anything but this machine is refused and reported (the run fails). No request can
  reach a real provider whatever a program is told.
- **the model's address**: `tools/worker/run-worker.ts` has no setting for it outside `--dry` (product gap, below); a
  request to `api.anthropic.com` made with node:https goes to the model stand-in instead.
- **the clock** (only for programs a scenario names): `Date.now()` and `new Date()` moved by the number in a file.

A **supervisor** (`lib/proc.ts`) restarts a program that ends by itself after 2 s, as a process manager would. The
repository names no process manager (product gap, below); without one, a program that dies stays dead.

Each run: a fresh stack; three creators sign in and get 300 credits; each starts two projects at once (an idea that
wants the video); the scenario makes its failure happen at a moment the seed chooses; the failure is taken away; the
work is let settle; a new creator starts a new project; the checks run (once nothing is queued or running, up to 2
minutes); everything is stopped and removed.

## The seven checks (after every scenario, `lib/invariants.ts`)

0. **Nothing else went down.** No program ended by itself (exit without a signal from the suite): a failure of one part
   must not take another program down. (The requirement's title; the six below are its "After each".)

1. **Money.** For each creator, the balance is the sum of grants and charges, and the creator's own view agrees; every
   charge has its provider cost. Every model reply the stand-in finished (BILLED) is on exactly one call record, settled
   and charged; a billed reply that is not charged is a violation, said to be "left for the team" when an alert names
   its call. Nothing is charged for a reply the provider never sent; a request id on two call records is a double
   charge. For the voice, per project: what stays charged equals what the provider billed; a request of unknown
   outcome (dropped, hung) may stay charged only with a `voice_unconfirmed` alert naming the project (REQ-PROD-80).
   For each job container: its record is closed and its charges are its blocks; it did not run longer than it paid for.
   Redone work after a real crash is charged again (decision 72): the check compares with what the provider billed,
   so a redo the provider billed twice is charged twice, and that is right.
2. **Work.** Every file a row says is kept is in the store, whole (the right length); every code version's files are
   there; a project that had a video before the failure still has one. Every project ends normally (waiting for the
   creator with a video; for the Docker script, with the plan after a draft), or stops with an alert naming it, or is
   paused for credits at a balance of zero. A project in `queued` or `running` with no progress for 90 s is **STUCK**
   (progress: its row changed, a turn started, saved or ended, a credit entry, a session entry).
3. **Leftovers.** No process of the run outlives its program (the Agent SDK's programs are found by their owner tag,
   the rest by the run's name in their environment or a working folder under the run's); no container of the run; no
   project lease expired and still held; no render slot claim past its lease; no checkout claim past its time; no turn
   left open; nothing left in a worker's `work/` or `scratch/`, nor new in any program's TMPDIR.
4. **Isolation.** Projects the failure did not touch finished within normal time: three times the slowest project of a
   calm run of the same work, plus 20 s (a lease and a restart). Not applied when the failure touched everyone.
5. **The team was told.** An alert (of the kinds the scenario names, if it names some), or a health flag (lib/ops'
   `health()`), within **100 s** of the failure's start. A normal stop (SIGTERM, a deploy) needs none.
6. **New work afterwards.** A new creator's new project goes through, within normal time.

Stated times come from the stack's test settings: `PROJECT_LEASE_MS=8000`, `OPEN_MODEL_CALL_ALERT_MINUTES=1`, the
scheduler's sweeps every 5 s (charges pending, open calls), alert delivery every 2 s, `VOICE_REQUEST_TIMEOUT_MS=20000`,
`WORKER_STOP_GRACE_MS=15000`. They are test values, not product decisions.

### What the checks cannot see

- Run credentials live in the gateway's memory: a credential is seen as leftover only as the process that holds it.
- "Billed" is the stand-in's rule (a finished reply is billed, a cut one maybe). What Anthropic or ElevenLabs really
  bill for a cut reply is not in `docs/evidence`.
- Store faults are the stand-in's; what Supabase Storage answers when it is out of space is not in `docs/evidence`: the
  suite answers an upload HTTP 400 with `statusCode` "507" `InsufficientStorage` in the body, its other errors' shape.
- The clock: only `Date` in a Node program moves; the Agent SDK's program, ffmpeg, Docker and Postgres keep the real
  clock. No faketime on the machine.
- The local disk filling (the worker's own workspace) is not made to happen: the disk-full scenario is the store's.
- The web app's pages are not rendered; creators use its routes.
- Timing-dependent moments ("mid-render" with the stand-in renderer, "mid-stream") are as close as a hook allows.
- What happens on Modal, Supabase or Stripe themselves: everything here is a stand-in.

## The scenarios (`scenarios.ts`)

Each states what SHOULD happen according to the requirements (its `should`), and runs with its moment chosen by the seed:
which project, and which moment of its turn: a model request (`model`), a model reply hung mid-stream
(`model-mid-stream`), the voice request (`voice`), a save to the store (`save`), the insert of a charge (`charge`, seen
in the database proxy), or a render under way (`render`).

Alone: one worker killed / stopped / frozen; every worker killed; every worker down for 100 s; the web server killed;
the billing proxy killed mid-request; the scheduler killed mid-task; the database unreachable, slow, restarted,
connections dropped, partitioned; the store failing, slow, hanging, out of space (the disk full), lying; the model failing,
overloaded, slow, answering garbage, broken JSON, unknown tools, nonsense arguments, hanging for one creator; the voice
failing, slow, hanging, dropping, answering nonsense; Stripe failing, slow, nonsense while creators pay; the web server
killed mid-webhook; a render's job container killed, taken away, frozen; the worker driving a render killed; the clock
jumping; a deploy replacing every program.

Pairs, each chosen because the two failures meet on the same state (the reason is in each pair's `should`): worker
killed + database restart; worker killed + store failing; worker killed + scheduler killed; web + worker-a (whose
screening service the app uses); model hang + worker killed; database slow + voice dropping; deploy + database restart.

**Not injected, and why:**
- **The tool service killed**: it does not exist yet (the screening service and the tools run inside the worker).
- **The command container** (lib/commands): not wired into `tools/worker/run-worker.ts` (nothing passes `commands` to
  ProjectWorker outside tests), so no command container runs in the real worker; there is nothing to kill.
- **"Taken away by the provider" on Modal**: Docker stands in (`docker rm -f`); Modal's preemption is not caused here.
- **The local disk full**: see above.

## Findings

A scenario whose checks fail is a FINDING. It is listed in `findings.ts`, and its tests are titled
`FAULT (<severity>) <what>` and **left failing**: the suite does not fix product code. Remove the entry when the product
is fixed and the scenario passes. The list, with seeds and reproductions, is in `docs/handover/chaos-suite.md` and the
Verifier's report.

## Add a scenario

Add an object to `ALONE` or `PAIRS` in `scenarios.ts`:

```ts
{
  id: 'store-slow-reads', runs: 3,
  title: 'File storage slow on reads only',
  should: 'What the requirements say should happen (name the rows).',
  toldBy: (a) => a.kind === 'some_alert',          // optional: the alerts that count as telling the team
  everyoneTouched: true,                            // optional: a global failure (isolation does not apply)
  async inject(ctx) {
    await sleep(ctx.rand() * 2000);                  // choose the moment from the seed (ctx.rand, ctx.pick)
    ctx.faultStarts();
    ctx.stack.supabase.rules.push({ id: 'slow-get', match: (r) => r.method === 'GET', fault: { kind: 'slow', ms: 3000 } });
    await sleep(20_000);
    ctx.stack.supabase.rules.length = 0;
    ctx.faultEnds();                                 // the runner then lets the work settle and runs the six checks
  },
  async extra(ctx) { return []; },                  // optional: checks of its own, as violation sentences
}
```

The tools a scenario has (`lib/runner.ts`, `Ctx`): `ctx.stack.proc(name)` (`kill`, `signal`, `freeze`, `thaw`, `stop`,
`start`, `holdDown`), `ctx.stack.proxy` (`set({kind: 'delay' | 'blackhole' | 'refuse' | 'pass'}, listener?)`, `drop`,
`restart(ms)`), `ctx.stack.model.rules`, `ctx.stack.voice.rules`, `ctx.stack.supabase.rules`,
`ctx.stack.stripeFaults.rules`, `ctx.stack.setClock(name, ms)`; moments: `ctx.atModelRequest`, `ctx.atVoiceRequest`,
`ctx.atStorage`, `ctx.atSql` (each runs your action while the request is held); `ctx.holderOf(projectId)`;
`ctx.touch(tag)` to mark whose work the failure touched.

## Replay a seed

Every run prints `replay: CHAOS_SCENARIO=<id> CHAOS_SEED=<n>`. The seed chooses the project, the moment and any delay;
the same seed makes the same choices. The rest (process scheduling, how far a turn got when a timer fired) is the
machine's, so a replay hits the same moment of the same project, not always the same instruction.

## A reduced form for the deployed stack (DESIGNED, not built)

What it would do, against the deployed stack (Vercel's web app, the worker and scheduler on their host, Supabase, Modal,
Stripe in test mode, and the real Anthropic and ElevenLabs only where said):

- **Who**: two test creators of the team's own, on Stripe test mode, with a small grant (for example 20 credits each).
- **The work**: each sends one idea that wants a plan, not a video (one screening call and one short turn: about a cent
  of model cost on Haiku-class models each), then one that wants a video only in the runs that need a render.
- **Failures it may cause**, all of the team's own processes, none of a provider's: (1) one worker killed (the host's
  "restart" of one instance) at a moment chosen by a seed, mid-turn; (2) the scheduler restarted mid-task; (3) a deploy
  of the same version while a turn runs; (4) the web app's instance restarted. It does not cut the database (Supabase's)
  or make a provider fail; those stay local-only.
- **Checks**, the same six where they can be read from outside: money from `credit_entries` and `credit_model_calls`
  (with Anthropic's usage console for the period as the bill), work from `project_files` and the bucket's listing,
  leftovers from the host's list of instances and Modal's Sandboxes tagged `vf_*`, the team told from `alerts`,
  isolation by comparing the second creator's time with a calm run the same day, new work by one more plan.
- **What it would spend**: about ten short model turns and ten screening calls a run (on the order of 10 to 30 cents of
  model cost), no voice (a plan needs none), no render unless asked (a render: one Modal Sandbox for a draft, a few cents),
  Stripe test mode (free), Supabase's free storage. Run on demand, never on a schedule, by a person who can see the bill.
- **Not built**: it needs the deployed stack's addresses, a team account to kill an instance on the host, and a way to
  run SQL read-only against production; none is decided.
