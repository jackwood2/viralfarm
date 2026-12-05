// The voice tool on ElevenLabs (REQ-PROD-58, 60, 61, 62): implements lib/runner's VoiceTool. The money rules are in
// README.md ("Charges and retries"); in short:
//
// 1. The text is checked: not empty, at most VOICE_MAX_CHARACTERS characters (Unicode code points). Otherwise it is
//    refused ('invalid') and nothing is charged or sent.
// 2. Every request attempt is covered by a charge taken BEFORE it (lib/credits' chargeUpfront, kind voice): characters ×
//    VOICE_USD_MICROS_PER_CHARACTER. A balance that does not cover it: refused ('credits'), nothing sent.
// 3. A charge is RETURNED only when it is known ElevenLabs did not bill the attempt: an HTTP error status (no audio), or
//    a connection that failed before the request was sent. Such an attempt's charge is carried to the next try.
// 4. An attempt whose outcome is unknown (the connection dropped or reset, our time limit passed, the body unreadable,
//    a 200 without audio, the turn aborted while the request was in flight) may have been billed: its charge STANDS,
//    one voice_unconfirmed alert names the creator, the project and the amount (the team may return it by hand), and
//    the tool does NOT try again (REQ-PROD-80, decisions 98, 99): the agent is told the voice was not made and that
//    asking again is a new charge. Retries happen only after an attempt known not to have been billed (3).
// 5. A 200 with audio is billed and kept: never retried, never returned. Its words come from `alignment`, else
//    `normalized_alignment`, else are ESTIMATED (spread evenly over the audio's length, each word marked est: true), so
//    no second paid request is made.
// 6. The charge is reconciled to what ElevenLabs reports it billed (`character-cost` × the rate), exactly, when the
//    header is present.
// 7. An alert that cannot be written (the database down) is retried in the background until it is.
// 8. Every charge is recorded BEFORE it is taken as an attempt awaiting the provider's answer (./attempts.ts,
//    public.voice_attempts) and settled once when its end is known (answered, returned, not charged, unconfirmed). If
//    this process dies while a request is in flight, the attempt stays open and lib/ops' raise_voice_unconfirmed raises
//    the one voice_unconfirmed alert later (REQ-PROD-80); an attempt the scheduler already raised is not raised again.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { chargeUpfront, returnCharge, swapVoiceCharge, formatCredits, type Env as CreditsEnv } from '../credits';
import type { VoiceRequest, VoiceResult, VoiceTool, WrittenFile } from '../runner/tools';
import { resolveInside } from '../runner/workspace';
import { WORKSPACE } from '../projects/types';
import { readVoiceConfig, type Env, type VoiceConfig } from './config';
import { mp3Seconds, speakOnce, wavSeconds, type Attempt } from './elevenlabs';
import { openVoiceAttempt, settleVoiceAttempt, type AttemptEnd } from './attempts';
import { AlignmentError, estimateWords, groupWords, type Word } from './words';

type Db = Parameters<typeof chargeUpfront>[0];
type Alert = (kind: string, detail: Record<string, unknown>) => Promise<void>;

export interface VoiceLogEntry { level: 'info' | 'warn' | 'error'; event: string; detail?: Record<string, unknown> }

export interface ElevenLabsVoiceOptions {
  /** Where credits are charged and returned (lib/credits on Postgres). */
  db: Db;
  /** The voice settings and lib/credits' settings. process.env by default. */
  env?: Env;
  /** Raises an alert to the team. Default: a row in public.alerts through `db`. */
  alert?: Alert;
  /** Milliseconds before retry n (1, 2, ...). Default: 500 × 2^(n-1). */
  backoffMs?: (retry: number) => number;
  fetch?: typeof fetch;
  log?: (e: VoiceLogEntry) => void;
}

const AUDIO_EXTENSIONS = ['.wav', '.mp3', '.ogg', '.opus', '.flac', '.m4a', '.aac'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done);
});

/** One charge taken before a request: the entry, the credits it took, the dollars it stands for, its key (and attempt's). */
interface Charge { entryId: number; microCredits: number; usdMicros: number; key: string }

/** Backoff of an alert's retries: the next turn of the event loop, then 1 ms, doubling, at most a minute apart. */
const ALERT_RETRY_FIRST_MS = 0;
const ALERT_RETRY_MAX_MS = 60_000;

export class ElevenLabsVoice implements VoiceTool {
  readonly config: VoiceConfig;
  private readonly env: Env;
  private readonly alertWriter: Alert;
  private readonly backoff: (n: number) => number;
  private readonly fetchImpl: typeof fetch;
  /** Read at each call (a test may replace it). */
  log: (e: VoiceLogEntry) => void;
  /** Alerts waiting for the database (V7): retried until written. */
  private pendingAlerts = 0;

  constructor(private readonly o: ElevenLabsVoiceOptions) {
    this.env = o.env ?? process.env;
    this.config = readVoiceConfig(this.env); // every setting checked when the tool is made
    this.alertWriter = o.alert ?? (async (kind, detail) => { await o.db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [kind, JSON.stringify(detail)]); });
    this.backoff = o.backoffMs ?? ((n) => 500 * 2 ** (n - 1));
    this.fetchImpl = o.fetch ?? fetch;
    this.log = o.log ?? (() => {});
  }

  /** Alerts not yet written (the database was unreachable); each is retried until it is. */
  get alertsPending(): number { return this.pendingAlerts; }

  /** Resolves once every alert raised so far has been written (for a clean shutdown, or a test), or after `maxMs`. */
  async alertsWritten(maxMs = 60_000): Promise<boolean> {
    const until = Date.now() + maxMs;
    while (this.pendingAlerts > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    return this.pendingAlerts === 0;
  }

  /**
   * Settles the charge's attempt (./attempts.ts). True: settled now; false: it was already settled (the scheduler
   * raised it); null: the database failed (logged; the scheduler will settle it, perhaps with an alert).
   */
  private async settle(key: string, end: AttemptEnd, ids: Record<string, unknown>): Promise<boolean | null> {
    try {
      const now = await settleVoiceAttempt(this.o.db, key, end);
      if (!now) this.log({ level: 'warn', event: 'voice.attempt_already_settled', detail: { ...ids, end } });
      return now;
    } catch (e) {
      this.log({ level: 'error', event: 'voice.attempt_unsettled', detail: { ...ids, end, error: String((e as Error)?.message ?? e).slice(0, 200) } });
      return null;
    }
  }

  /** The price of a text in millionths of a dollar, and its length in characters (code points). */
  price(text: string): { characters: number; usdMicros: number } {
    const characters = [...text].length;
    return { characters, usdMicros: characters * this.config.usdMicrosPerCharacter };
  }

  /**
   * Raises an alert to the team. If it cannot be written now, it is retried in the background (1 ms, doubling, at most a
   * minute apart) until it is; every failure is logged. Never throws, never waits for a retry.
   */
  private raise(kind: string, detail: Record<string, unknown>): Promise<void> {
    const attempt = async (n: number): Promise<boolean> => {
      try { await this.alertWriter(kind, detail); if (n > 0) this.log({ level: 'info', event: 'voice.alert_written_late', detail: { kind, tries: n + 1 } }); return true; } catch (e) {
        this.log({ level: 'error', event: 'voice.alert_failed', detail: { kind, try: n + 1, error: String((e as Error)?.message ?? e).slice(0, 200) } });
        return false;
      }
    };
    const later = (n: number, wait: number) => {
      const go = () => { void attempt(n).then((ok) => { if (ok) this.pendingAlerts -= 1; else later(n + 1, Math.min(Math.max(1, wait * 2), ALERT_RETRY_MAX_MS)); }); };
      if (wait <= 0) { setImmediate(go).unref?.(); return; }
      setTimeout(go, wait).unref?.();
    };
    return attempt(0).then((ok) => { if (!ok) { this.pendingAlerts += 1; later(1, ALERT_RETRY_FIRST_MS); } });
  }

  async speak(r: VoiceRequest): Promise<VoiceResult> {
    const c = this.config;
    const text = typeof r.text === 'string' ? r.text.trim() : '';
    if (!text) return { ok: false, refused: 'invalid', message: 'there is no text to speak; nothing was charged', costMicroCredits: 0 };
    if (!NAME.test(r.name)) return { ok: false, refused: 'invalid', message: `"${r.name}" is not a voice name; nothing was charged`, costMicroCredits: 0 };
    const { characters, usdMicros } = this.price(text);
    if (characters > c.maxCharacters) {
      return { ok: false, refused: 'invalid', message: `the text is ${characters} characters; one voice takes at most ${c.maxCharacters}. Split the narration into parts (a name for each). Nothing was charged.`, costMicroCredits: 0 };
    }
    const ids = { projectId: r.projectId, creatorId: r.creatorId, turnId: r.turnId, characters };

    // REQ-PROD-61: charged before the request.
    // The attempt is recorded first (./attempts.ts): a death between the two leaves an open attempt, never a charge
    // nobody knows about; one that cannot be recorded stops here, before anything is charged.
    const take = async (usd: number, key: string): Promise<Charge | { refused: true; balance: number; price: number }> => {
      await openVoiceAttempt(this.o.db, { creatorId: r.creatorId, projectId: r.projectId, turnId: r.turnId, chargeKey: key, characters, usdMicros: usd });
      const w = await chargeUpfront(this.o.db, { creatorId: r.creatorId, projectId: r.projectId, kind: 'voice', providerCostUsdMicros: usd, idempotencyKey: key }, { env: this.env as CreditsEnv });
      if (!w.ok) { await this.settle(key, 'not_charged', ids); return { refused: true, balance: w.balanceMicroCredits, price: w.priceMicroCredits }; }
      return { entryId: w.entry.id, microCredits: -w.entry.microCredits, usdMicros: usd, key };
    };
    const first = await take(usdMicros, `voice:${r.turnId}:${randomUUID()}`);
    if ('refused' in first) {
      return { ok: false, refused: 'credits', message: `the balance (${formatCredits(Math.max(0, first.balance), 2)} credits) does not cover the voice (${formatCredits(first.price, 2)} credits); nothing was charged`, costMicroCredits: 0 };
    }

    /** Credits that stay charged for this speak. */
    let stands = 0;
    /** The charge covering the next attempt (carried after an attempt known not to have been billed). */
    let current: Charge | null = first;
    /** Gives a charge back; false (and raised, retried) if the database would not take it: the charge then stands. */
    const giveBack = async (ch: Charge): Promise<boolean> => {
      try { await returnCharge(this.o.db, { entryId: ch.entryId }); await this.settle(ch.key, 'returned', ids); return true; } catch (e) {
        await this.settle(ch.key, 'return_failed', ids);
        this.log({ level: 'error', event: 'voice.return_failed', detail: { ...ids, entryId: ch.entryId, error: (e as Error)?.message } });
        await this.raise('voice_charge_not_returned', { ...ids, entryId: ch.entryId, microCredits: ch.microCredits, error: String((e as Error)?.message ?? e).slice(0, 300) });
        return false;
      }
    };
    /** The carried charge, if any, given back (nothing was billed against it). */
    const settleCurrent = async (): Promise<boolean> => {
      if (!current) return true;
      const ch = current;
      current = null;
      const back = await giveBack(ch);
      if (!back) stands += ch.microCredits;
      return back;
    };

    const tries: { why: string; status: number | null; code: string | null; requestId: string | null; billed: 'no' | 'unknown' }[] = [];
    let ok: Extract<Attempt, { kind: 'ok' }> | null = null;
    let okCharge: Charge | null = null;
    let stopped = false;
    let creditsShort: { balance: number; price: number } | null = null;
    for (let n = 0; n <= c.retries; n++) {
      if (n > 0) await sleep(this.backoff(n), r.signal);
      if (r.signal.aborted) { stopped = true; break; } // nothing sent: the carried charge goes back below
      if (!current) {
        const next = await take(usdMicros, `voice:${r.turnId}:${randomUUID()}`);
        if ('refused' in next) { creditsShort = next; break; }
        current = next;
      }
      let a: Attempt;
      try {
        a = await speakOnce({ baseUrl: c.baseUrl, apiKey: c.apiKey, voiceId: c.voiceId, model: c.model, outputFormat: c.outputFormat, text, signal: r.signal, timeoutMs: c.requestTimeoutMs }, this.fetchImpl);
      } catch (e) {
        if (!r.signal.aborted) throw e;
        // The turn was stopped while the request was in flight: it may have been answered and billed.
        a = { kind: 'unknown', why: 'the turn was stopped while the request was in flight', status: null, code: null, requestId: null };
        stopped = true;
      }
      if (a.kind === 'ok') { ok = a; okCharge = current; current = null; await this.settle(okCharge!.key, 'answered', ids); break; }
      const billed = a.kind === 'unknown' ? 'unknown' as const : 'no' as const;
      tries.push({ why: a.why, status: a.status, code: a.code, requestId: a.requestId, billed });
      this.log({ level: 'warn', event: `voice.try_${a.kind}`, detail: { ...ids, try: n + 1, why: a.why, requestId: a.requestId } });
      if (a.kind === 'unknown') {
        // REQ-PROD-80: the charge stands; the team may return it by hand (lib/credits returnCharge) once ElevenLabs'
        // history shows it was not billed. No retry by the tool: a retry would be a second bill for one voice.
        const ch = current!;
        current = null;
        stands += ch.microCredits;
        // the attempt settled as unconfirmed here; if the scheduler got there first it has raised it already
        const mine = await this.settle(ch.key, 'unconfirmed', ids);
        if (mine !== false) await this.raise('voice_unconfirmed', { ...ids, entryId: ch.entryId, microCredits: ch.microCredits, providerCostUsdMicros: ch.usdMicros, why: a.why, status: a.status, requestId: a.requestId, try: n + 1 });
        if (stopped) break;
        return {
          ok: false, refused: 'failed', costMicroCredits: stands,
          message: `the voice was not made: the voice service's answer was lost (${a.why}), so it may have billed the request. ${formatCredits(stands, 2)} credits stay charged; the team checks and returns them if nothing was billed. Asking make_voice again is a new request and a new charge.`,
        };
      }
      if (a.kind === 'account_out_of_credit' || a.kind === 'refused') {
        const back = await settleCurrent();
        await this.raise(a.kind === 'account_out_of_credit' ? 'voice_provider_out_of_credits' : 'voice_request_refused', { ...ids, why: a.why, status: a.status, code: a.code, requestId: a.requestId });
        const said = a.kind === 'account_out_of_credit' ? 'a problem on ViralFarm\'s side, not the creator\'s' : `the voice service refused ViralFarm's request: ${a.why}`;
        return { ok: false, refused: 'unavailable', message: `voice is unavailable just now (${said}); ${back ? 'the charge was returned' : 'the charge will be returned by the team'}${this.standsText(stands, back)}. Go on without a new voice: show what you have, or ask the creator.`, costMicroCredits: stands };
      }
      // 'retry' or 'unsent': not billed; the charge is carried to the next try.
    }

    if (!ok) {
      const back = await settleCurrent();
      const unconfirmed = tries.filter((x) => x.billed === 'unknown').length;
      const kept = stands > 0 ? ` ${formatCredits(stands, 2)} credits stay charged for ${unconfirmed || 1} request${unconfirmed === 1 ? '' : 's'} the voice service may have billed (the team checks them and returns what was not billed).` : '';
      const returned = back ? (stands > 0 ? '' : ' The charge was returned.') : ' The charge will be returned by the team.';
      if (creditsShort) {
        return { ok: false, refused: 'credits', message: `the voice was not made: the balance (${formatCredits(Math.max(0, creditsShort.balance), 2)} credits) does not cover another try (${formatCredits(creditsShort.price, 2)} credits).${kept}${returned}`, costMicroCredits: stands };
      }
      if (stopped) return { ok: false, refused: 'failed', message: `the turn was stopped.${kept}${returned}`, costMicroCredits: stands };
      await this.raise('voice_failed', { ...ids, tries, microCreditsStanding: stands });
      return { ok: false, refused: 'failed', message: `the voice service failed ${tries.length} time${tries.length === 1 ? '' : 's'} (last: ${tries.at(-1)?.why ?? 'unknown'}).${kept}${returned} You may try make_voice once more later, or go on without it.`, costMicroCredits: stands };
    }

    // A 200 with audio: billed. Reconciled to what ElevenLabs says it billed (V6), then the words.
    const charge = await this.reconcile(okCharge!, ok.characterCost, ids);
    stands += charge;

    const ext = c.outputFormat.startsWith('wav_') ? '.wav' : '.mp3';
    const audioSeconds = ext === '.wav' ? wavSeconds(ok.audio) : mp3Seconds(ok.audio.length, c.outputFormat);
    let words: Word[] | null = null;
    let estimated = false;
    for (const al of [ok.alignment, ok.normalizedAlignment]) {
      if (words) break;
      try { words = groupWords(al); } catch (e) { if (!(e instanceof AlignmentError)) throw e; }
    }
    if (!words && audioSeconds !== null) {
      try { words = estimateWords(text, audioSeconds); estimated = true; } catch (e) { if (!(e instanceof AlignmentError)) throw e; }
    }
    if (!words) {
      await this.raise('voice_timings_unusable', { ...ids, requestId: ok.requestId, microCreditsStanding: stands });
      return { ok: false, refused: 'failed', message: `the voice was made and billed (${formatCredits(stands, 2)} credits stay charged), but its word timings were unusable and its length could not be read, so it cannot be used. Try make_voice once more, or go on without it.`, costMicroCredits: stands };
    }
    if (estimated) this.log({ level: 'warn', event: 'voice.words_estimated', detail: { ...ids, requestId: ok.requestId, seconds: audioSeconds } });

    const audioRel = `${WORKSPACE.voice}/${r.name}${ext}`;
    const wordsRel = `${WORKSPACE.voice}/${r.name}.words.json`;
    const audio = write(r.workspaceDir, audioRel, ok.audio);
    const wordsFile = write(r.workspaceDir, wordsRel, Buffer.from(JSON.stringify(words)));
    // Another take of the same name in another format would be picked up beside this one: remove it.
    for (const x of AUDIO_EXTENSIONS) if (x !== ext) fs.rmSync(resolveInside(r.workspaceDir, `${WORKSPACE.voice}/${r.name}${x}`), { force: true });
    const seconds = audioSeconds ?? words[words.length - 1].e;
    this.log({ level: 'info', event: 'voice.made', detail: { ...ids, tries: tries.length + 1, requestId: ok.requestId, characterCost: ok.characterCost, seconds, estimated } });
    return { ok: true, audio, words: wordsFile, seconds, costMicroCredits: stands, ...(estimated ? { wordsEstimated: true } : {}) };
  }

  private standsText(stands: number, back: boolean): string {
    return stands > 0 && back ? `; ${formatCredits(stands, 2)} credits stay charged for earlier requests the voice service may have billed` : '';
  }

  /**
   * V6: the billed attempt's charge made to equal what ElevenLabs reports it billed (`character-cost` × the rate),
   * exactly: the billed price is charged, then the first charge returned, both in one transaction (lib/credits
   * swapVoiceCharge; if the database fails it, nothing changed: the first charge stands, raised as voice_overcharged or
   * voice_cost_not_covered with the error). If the balance does not cover that,
   * a smaller charge is kept as it is (raised as voice_overcharged, for the team to refund the difference), and a larger
   * one takes the remainder alone (raised as voice_cost_not_covered if even that is refused). Returns the credits that
   * stand for this attempt.
   */
  private async reconcile(ch: Charge, characterCost: string | null, ids: Record<string, unknown>): Promise<number> {
    const cc = characterCost !== null && /^\d+$/.test(characterCost.trim()) ? Number(characterCost.trim()) : null;
    if (cc === null || !Number.isSafeInteger(cc)) return ch.microCredits;
    const billedUsd = cc * this.config.usdMicrosPerCharacter;
    if (billedUsd === ch.usdMicros) return ch.microCredits;
    const detail = { ...ids, entryId: ch.entryId, characterCost: cc, chargedUsdMicros: ch.usdMicros, billedUsdMicros: billedUsd };
    // V5-1: the billed charge and the first charge's return are ONE transaction (lib/credits swapVoiceCharge): a process
    // that dies in the middle leaves the first charge alone, never both.
    let exact: Awaited<ReturnType<typeof swapVoiceCharge>>;
    try {
      exact = await swapVoiceCharge(this.o.db, { entryId: ch.entryId, providerCostUsdMicros: billedUsd }, { env: this.env as CreditsEnv });
    } catch (e) {
      // Nothing was swapped (the database failed us): the first charge stands; the team settles the difference.
      const error = String((e as Error)?.message ?? e).slice(0, 300);
      this.log({ level: 'error', event: 'voice.reconcile_failed', detail: { ...detail, error } });
      if (billedUsd < ch.usdMicros) await this.raise('voice_overcharged', { ...detail, differenceUsdMicros: ch.usdMicros - billedUsd, error });
      else await this.raise('voice_cost_not_covered', { ...detail, remainderUsdMicros: billedUsd - ch.usdMicros, error });
      return ch.microCredits;
    }
    if (exact.ok) {
      this.log({ level: 'info', event: 'voice.reconciled', detail });
      return -exact.charged.microCredits;
    }
    if (billedUsd < ch.usdMicros) {
      await this.raise('voice_overcharged', { ...detail, differenceUsdMicros: ch.usdMicros - billedUsd });
      return ch.microCredits;
    }
    const rest = await chargeUpfront(this.o.db, { creatorId: ids.creatorId as string, projectId: ids.projectId as string, kind: 'voice', providerCostUsdMicros: billedUsd - ch.usdMicros, idempotencyKey: `voice_remainder:${ch.entryId}` }, { env: this.env as CreditsEnv });
    if (rest.ok) return ch.microCredits - rest.entry.microCredits;
    await this.raise('voice_cost_not_covered', { ...detail, remainderUsdMicros: billedUsd - ch.usdMicros });
    return ch.microCredits;
  }
}

function write(workspaceDir: string, rel: string, data: Buffer): WrittenFile {
  const full = resolveInside(workspaceDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return { path: rel, sha256: sha256(data), bytes: data.length };
}
