// Verifier phase 4 (2026-12-04): every log call site in lib/pipeline (grep of `log(` in lib/pipeline/*.ts, 18 sites
// in container.ts, stages.ts and worker.ts) fed through the default log, jsonLog (8d143a1: lib/ops's redacting
// logger), with poisoned values in every field each site passes: a provider key, a database URL, the creator's
// idea, a page's text with line breaks; and errors as host, agent, ledger and worker code throw them (a pg error
// with a numeric code, a HostError-like code, a worker "[code] message", an error named like a key, a plain
// object). Nothing poisoned may reach standard output. No Docker, no database.
// See docs/verification/pipeline-render-phase4-2026-12-04.md.
import { describe, it, expect } from 'vitest';
import { jsonLog, errorText, type LogEvent } from '../lib/pipeline';

const KEY = 'sk-ant-api03-' + 'Z'.repeat(60);
const DB = 'postgres://viralfarm:hunter2secret@db.internal:5432/prod';
const IDEA = 'my secret idea about a hamster empire';
const PAGE = 'the page said:\n' + IDEA + '\n' + KEY;
const POISON = [KEY, 'hunter2secret', 'hamster empire', 'Z'.repeat(20)];

function capture(fn: () => void): string[] {
  const original = process.stdout.write.bind(process.stdout);
  const out: string[] = [];
  (process.stdout as unknown as { write: unknown }).write = (chunk: unknown) => { out.push(String(chunk)); return true; };
  try { fn(); } finally { (process.stdout as unknown as { write: unknown }).write = original; }
  return out.join('').split('\n').filter((l) => l.trim() !== '');
}

class HostLike extends Error { code = 'exec-failed'; constructor(m: string) { super(m); this.name = 'HostError'; } }
const pgError = Object.assign(new Error(`duplicate key value violates "${IDEA}" (${DB})`), { code: '23505', detail: KEY });
const named = Object.assign(new Error(IDEA), { name: KEY });
const codeSmuggled = Object.assign(new Error('x'), { code: 'hamster-empire-' + 'z'.repeat(10) });
const ERRORS: unknown[] = [
  new HostLike(`docker exec failed: ${PAGE}`), pgError, named, codeSmuggled,
  new Error(`[page-error] the page threw: ${PAGE}`), `the agent failed: provider said ${KEY} about ${IDEA}`,
  { message: KEY, code: KEY }, errorText(new Error(PAGE)), `[${'a'.repeat(41)}] ${IDEA}`,
];

const ids = { job: '3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f', stage: 'check', attempt: 1 };
/** Each call site's event, as it is written in the source, with poison where the site passes a value through. */
function sites(err: unknown): LogEvent[] {
  return [
    { level: 'info', component: 'pipeline.container', ...ids, message: 'container started', container: `vf-${IDEA}`, kind: 'render', ms: 12 },
    { level: 'warn', component: 'pipeline.container', ...ids, message: 'claim lost: destroying the container', container: KEY },
    { level: 'info', component: 'pipeline.container', ...ids, message: 'container destroyed', container: KEY, ms: 5 },
    { level: 'info', component: 'pipeline.render', ...ids, message: 'render started', kind: 'draft', scale: 0.5 },
    { level: 'info', component: 'pipeline.render', ...ids, message: 'render finished', kind: 'final', frames: 90, width: 270, height: 480, ms: 1000, bytes: 12345 },
    { level: 'error', component: 'pipeline.container', ...ids, message: 'copy-in failed', error: err },
    { level: 'info', component: 'pipeline.worker', ...ids, message: 'stage claimed', worker: `w ${IDEA}`, fence: 3 },
    { level: 'warn', component: 'pipeline.worker', ...ids, message: 'lease renewal refused: the claim is no longer ours' },
    { level: 'warn', component: 'pipeline.worker', ...ids, message: 'lease renewal failed', error: err },
    { level: 'warn', component: 'pipeline.worker', ...ids, message: 'stage failed', ms: 9, costMicros: 10, error: err },
    { level: 'error', component: 'pipeline.worker', ...ids, message: 'late report failed', error: err },
    { level: 'info', component: 'pipeline.agent', ...ids, message: 'agent run ended', outcome: KEY, rounds: 1, tokens: 99, costMicros: 7 },
    { level: 'info', component: 'pipeline.voice', ...ids, message: 'voice made', words: 9, seconds: 3, costMicros: 1 },
    { level: 'info', component: 'pipeline.container', ...ids, message: 'container destroyed', container: KEY, kind: 'check' },
    { level: 'warn', component: 'pipeline.check', ...ids, message: 'draft failed the checks', round: 1, failed: `hook_text,${IDEA}`, measured: { text: PAGE } },
    { level: 'warn', component: 'pipeline.check', ...ids, message: 'final failed the checks', failed: KEY },
    { level: 'info', component: 'pipeline.container', ...ids, message: 'container started', container: KEY, kind: KEY },
    // a component or a level that is not one of the source's (a future call site)
    { level: 'nonsense' as any, component: `pipeline ${IDEA}`, ...ids, message: 'stage refused', job: IDEA, stage: KEY, attempt: 99 },
  ];
}

describe('pipeline-verify2: lib/pipeline log lines through jsonLog (REQ-TECH-65)', () => {
  it('no call site, given poisoned values and errors from host, agent, ledger and worker code, writes a credential, the idea or page text', () => {
    const lines: string[] = [];
    for (const e of ERRORS) lines.push(...capture(() => { for (const ev of sites(e)) jsonLog(ev); }));
    expect(lines.length).toBe(ERRORS.length * sites(null).length);
    const leaks = lines.filter((l) => POISON.some((p) => l.includes(p)));
    if (leaks.length) console.log(`pipeline-verify2-log leaks: ${leaks.slice(0, 3).join('\n')}`);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    expect(leaks).toEqual([]);
    // what does get through: ids, codes, numbers
    const sample = lines.find((l) => l.includes('render finished'))!;
    expect(JSON.parse(sample)).toMatchObject({ component: 'pipeline.render', jobId: ids.job, stage: 'check', attempt: 1, kind: 'final', count: 90, durationMs: 1000, bytes: 12345 });
    const coded = lines.find((l) => l.includes('copy-in failed') && l.includes('page-error'));
    expect(coded, 'a worker error\'s [code] is kept').toBeTruthy();
  });

  it('a code taken from an error\'s text is at most a 41-character lowercase identifier: recorded (an agent-chosen word can reach a line this way)', () => {
    const lines = capture(() => jsonLog({ level: 'warn', component: 'pipeline.worker', ...ids, message: 'stage failed', error: '[my-secret-idea-words] rest' }));
    console.log(`pipeline-verify2-log code from text: ${lines[0]}`);
    expect(JSON.parse(lines[0]).errorCode).toBe('my-secret-idea-words');
  });
});
