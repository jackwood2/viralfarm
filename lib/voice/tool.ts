// The voice tool on ElevenLabs (REQ-PROD-61, 62): implements lib/runner's VoiceTool.
//
// 1. The text is checked: not empty, at most VOICE_MAX_CHARACTERS characters (Unicode code points). Otherwise it is
//    refused ('invalid') and nothing is charged or sent.
// 2. The price, characters × VOICE_USD_MICROS_PER_CHARACTER, is charged BEFORE the request (lib/credits'
//    chargeUpfront, kind voice). A balance that does not cover it is refused ('credits'): nothing charged, nothing sent.
// 3. The request is tried once and retried up to VOICE_RETRIES times on a retryable failure (./elevenlabs.ts), with
//    exponential backoff. A malformed alignment counts as a failed try.
// 4. Every try failed: the charge is RETURNED (lib/credits' returnCharge) and the agent told ('failed'); the team is
//    alerted (voice_failed). ElevenLabs refused ViralFarm's own account for lack of credit (402): the charge is
//    returned, the team alerted (voice_provider_out_of_credits) and the agent told voice is unavailable ('unavailable')
//    — the creator is not at fault. A request refused for any other reason (a key, a permission, the request): the
//    charge returned, the team alerted (voice_request_refused), 'unavailable'.
// 5. On success: voice/<name>.<wav|mp3> and voice/<name>.words.json ([{ w, s, e }], words grouped on our side) are
//    written in the workspace, and their sha256 and length reported.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { chargeUpfront, returnCharge, formatCredits, type Env as CreditsEnv } from '../credits';
import type { VoiceRequest, VoiceResult, VoiceTool, WrittenFile } from '../runner/tools';
import { resolveInside } from '../runner/workspace';
import { WORKSPACE } from '../projects/types';
import { readVoiceConfig, type Env, type VoiceConfig } from './config';
import { speakOnce, wavSeconds, type Attempt } from './elevenlabs';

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

export class ElevenLabsVoice implements VoiceTool {
  readonly config: VoiceConfig;
  private readonly env: Env;
  private readonly alert: Alert;
  private readonly backoff: (n: number) => number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (e: VoiceLogEntry) => void;

  constructor(private readonly o: ElevenLabsVoiceOptions) {
    this.env = o.env ?? process.env;
    this.config = readVoiceConfig(this.env); // every setting checked when the tool is made
    this.alert = o.alert ?? (async (kind, detail) => { await o.db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [kind, JSON.stringify(detail)]); });
    this.backoff = o.backoffMs ?? ((n) => 500 * 2 ** (n - 1));
    this.fetchImpl = o.fetch ?? fetch;
    this.log = o.log ?? (() => {});
  }

  /** The price of a text in millionths of a dollar, and its length in characters (code points). */
  price(text: string): { characters: number; usdMicros: number } {
    const characters = [...text].length;
    return { characters, usdMicros: characters * this.config.usdMicrosPerCharacter };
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

    // REQ-PROD-61: charged before the request.
    const charged = await chargeUpfront(this.o.db, {
      creatorId: r.creatorId, projectId: r.projectId, kind: 'voice', providerCostUsdMicros: usdMicros, idempotencyKey: `voice:${r.turnId}:${randomUUID()}`,
    }, { env: this.env as CreditsEnv });
    if (!charged.ok) {
      return { ok: false, refused: 'credits', message: `the balance (${formatCredits(Math.max(0, charged.balanceMicroCredits), 2)} credits) does not cover the voice (${formatCredits(charged.priceMicroCredits, 2)} credits); nothing was charged`, costMicroCredits: 0 };
    }
    const entryId = charged.entry.id;
    const cost = -charged.entry.microCredits;
    const ids = { projectId: r.projectId, creatorId: r.creatorId, turnId: r.turnId, entryId, characters };
    const giveBack = async (): Promise<boolean> => {
      try { await returnCharge(this.o.db, { entryId }); return true; } catch (e) {
        this.log({ level: 'error', event: 'voice.return_failed', detail: { ...ids, error: (e as Error)?.message } });
        await this.alert('voice_charge_not_returned', { ...ids, error: String((e as Error)?.message ?? e).slice(0, 300) }).catch(() => {});
        return false;
      }
    };
    const raise = (kind: string, detail: Record<string, unknown>) => this.alert(kind, { ...ids, ...detail }).catch((e) => this.log({ level: 'error', event: 'voice.alert_failed', detail: { kind, error: (e as Error)?.message } }));

    const tries: { why: string; status: number | null; code: string | null; requestId: string | null }[] = [];
    let ok: Extract<Attempt, { kind: 'ok' }> | null = null;
    for (let n = 0; n <= c.retries; n++) {
      if (n > 0) await sleep(this.backoff(n), r.signal);
      if (r.signal.aborted) break;
      let a: Attempt;
      try {
        a = await speakOnce({ baseUrl: c.baseUrl, apiKey: c.apiKey, voiceId: c.voiceId, model: c.model, outputFormat: c.outputFormat, text, signal: r.signal }, this.fetchImpl);
      } catch (e) {
        if (r.signal.aborted) break;
        throw e;
      }
      if (a.kind === 'ok') { ok = a; break; }
      tries.push({ why: a.why, status: a.status, code: a.code, requestId: a.requestId });
      this.log({ level: 'warn', event: `voice.try_${a.kind}`, detail: { ...ids, try: n + 1, why: a.why, requestId: a.requestId } });
      if (a.kind === 'account_out_of_credit') {
        const back = await giveBack();
        await raise('voice_provider_out_of_credits', { why: a.why, status: a.status, code: a.code, requestId: a.requestId });
        return { ok: false, refused: 'unavailable', message: `voice is unavailable just now (a problem on ViralFarm's side, not the creator's); ${back ? 'the charge was returned' : 'the charge will be returned by the team'}. Go on without a new voice: show what you have, or ask the creator.`, costMicroCredits: back ? 0 : cost };
      }
      if (a.kind === 'refused') {
        const back = await giveBack();
        await raise('voice_request_refused', { why: a.why, status: a.status, code: a.code, requestId: a.requestId });
        return { ok: false, refused: 'unavailable', message: `voice is unavailable just now (the voice service refused ViralFarm's request: ${a.why}); ${back ? 'the charge was returned' : 'the charge will be returned by the team'}.`, costMicroCredits: back ? 0 : cost };
      }
    }

    if (!ok) {
      const back = await giveBack();
      if (r.signal.aborted) return { ok: false, refused: 'failed', message: `the turn was stopped; ${back ? 'the charge was returned' : 'the charge will be returned by the team'}`, costMicroCredits: back ? 0 : cost };
      await raise('voice_failed', { tries });
      return { ok: false, refused: 'failed', message: `the voice service failed ${tries.length} time${tries.length === 1 ? '' : 's'} (last: ${tries.at(-1)?.why ?? 'unknown'}); ${back ? 'the charge was returned' : 'the charge will be returned by the team'}. You may try make_voice once more later, or go on without it.`, costMicroCredits: back ? 0 : cost };
    }

    const ext = c.outputFormat.startsWith('wav_') ? '.wav' : '.mp3';
    const audioRel = `${WORKSPACE.voice}/${r.name}${ext}`;
    const wordsRel = `${WORKSPACE.voice}/${r.name}.words.json`;
    const wordsBytes = Buffer.from(JSON.stringify(ok.words));
    const audio = write(r.workspaceDir, audioRel, ok.audio);
    const words = write(r.workspaceDir, wordsRel, wordsBytes);
    // Another take of the same name in another format would be picked up beside this one: remove it.
    for (const x of AUDIO_EXTENSIONS) if (x !== ext) fs.rmSync(resolveInside(r.workspaceDir, `${WORKSPACE.voice}/${r.name}${x}`), { force: true });
    const seconds = (ext === '.wav' ? wavSeconds(ok.audio) : null) ?? ok.words[ok.words.length - 1].e;
    this.log({ level: 'info', event: 'voice.made', detail: { ...ids, tries: tries.length + 1, requestId: ok.requestId, characterCost: ok.characterCost, seconds } });
    return { ok: true, audio, words, seconds, costMicroCredits: cost };
  }
}

function write(workspaceDir: string, rel: string, data: Buffer): WrittenFile {
  const full = resolveInside(workspaceDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return { path: rel, sha256: sha256(data), bytes: data.length };
}
