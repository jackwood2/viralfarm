// REQ-PROD-81 (decision 107): the agent can report a problem to the team. RTM: "the agent's report becomes one alert
// naming the creator and project with its bounded text; hostile text in it is shown as text on the team's page; the
// turn goes on; a report past the limit is refused; nothing but the model request is charged".
//
// On the REAL Agent SDK through the REAL gateway to the scripted stand-in Messages API (tests/helpers/runner-harness.ts),
// with lib/ops' alert writer on a real Postgres (tests/helpers/ledger-db.ts). No cost. Test values:
// AGENT_REPORTS_PER_TURN = 2.
//
// NOT proven here (owed): "shown as text on the team's page". The page is web/'s, which another agent is building; this
// file proves only that the stored value is the agent's raw text (markup and SQL left as they were, nothing escaped or
// interpreted on the way in) and that the alert delivered to the chat service withholds it. A test of the page showing
// it as text belongs with web/.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { alertPayload, alertingProblemReporter, AGENT_REPORT_ALERT, ALERT_SENTENCES } from '../lib/ops';
import { cleanReportText, defaultSystemPrompt, MAX_REPORT_CHARACTERS, readRunnerConfig, REPORT_TOOL, TOOL_NAMES } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { startHarness, turn, CREATOR, PROJECT, type Harness } from './helpers/runner-harness';
import { lastToolResults, MCP_PREFIX } from './helpers/runner-upstream';

let t: LedgerTestDb;
beforeAll(async () => { t = await createLedgerTestDb('reqprod81'); });
afterAll(async () => { await t?.drop(); });

const LIMIT = 2;
/** Markup, a quote-breaking SQL fragment, a NUL, a lone surrogate and a carriage return: what a hostile film or idea could make the agent write. */
const HOSTILE = `render_draft failed 3 times: <script>alert("team")</script> <img src=x onerror=alert(1)> '); drop table alerts; -- \u0000end \uD800 x\r\nline two`;
const HOSTILE_STORED = `render_draft failed 3 times: <script>alert("team")</script> <img src=x onerror=alert(1)> '); drop table alerts; -- end � x\nline two`;

const reports = async (turnId?: string) =>
  (await t.pool.query(`select id, kind, job_id, created_at, detail from alerts where kind = $1 ${turnId ? `and detail->>'turnId' = $2` : ''} order by id`, turnId ? [AGENT_REPORT_ALERT, turnId] : [AGENT_REPORT_ALERT])).rows as
    { id: number; kind: string; job_id: string | null; created_at: Date; detail: Record<string, unknown> }[];

describe('REQ-PROD-81: the agent reports a problem to the team', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness({ settings: { AGENT_REPORTS_PER_TURN: String(LIMIT) }, reporter: alertingProblemReporter(t.pool) }); });
  afterAll(async () => { await h?.close(); });

  it('two reports become two alerts naming the creator and the project with the bounded text; a third is refused; the turn goes on; only model requests are charged', async () => {
    const long = 'x'.repeat(MAX_REPORT_CHARACTERS + 500);
    const seen: { tools: string[]; results: { text: string; isError: boolean }[] }[] = [];
    h.model.push(
      (req) => {
        seen.push({ tools: req.body.tools!.map((x) => x.name), results: [] });
        return { tools: [{ name: REPORT_TOOL, input: { problem: HOSTILE } }] };
      },
      (req) => {
        seen.push({ tools: [], results: lastToolResults(req) });
        return { tools: [{ name: REPORT_TOOL, input: { problem: long } }] };
      },
      (req) => {
        seen.push({ tools: [], results: lastToolResults(req) });
        return { tools: [{ name: REPORT_TOOL, input: { problem: 'a third report' } }] };
      },
      (req) => {
        seen.push({ tools: [], results: lastToolResults(req) });
        return { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: 'export const film = 1;' } }] };
      },
      (req) => {
        seen.push({ tools: [], results: lastToolResults(req) });
        return { tools: [{ name: 'show_plan', input: { title: 'Plan', markdown: '1. hook' } }] };
      },
    );
    const balanceBefore = h.charger.balance(CREATOR);
    const turnId = 'turn-report-1';
    const r = await turn(h, { kind: 'idea', text: 'a cat on the moon', wants: 'intermediate' }, { turnId });

    // the tool is offered beside the others; the turn ran to its own ending (show_plan), after the reports
    expect(seen[0].tools).toContain(MCP_PREFIX + REPORT_TOOL);
    expect(r.outcome).toMatchObject({ kind: 'intermediate', title: 'Plan' });
    expect(h.model.remaining()).toBe(0);

    // two accepted, the third refused with a note, then write_file and show_plan worked
    expect(seen[1].results[0]).toMatchObject({ isError: false });
    expect(seen[1].results[0].text).toMatch(/Sent to ViralFarm's team \(report 1 of at most 2 this turn\)/);
    expect(seen[1].results[0].text).toMatch(/This step cost 0\.00 credits\./);
    expect(seen[2].results[0].text).toMatch(/report 2 of at most 2/);
    expect(seen[2].results[0].text).toMatch(new RegExp(`cut to its first ${MAX_REPORT_CHARACTERS} characters`));
    expect(seen[3].results[0]).toMatchObject({ isError: true });
    expect(seen[3].results[0].text).toMatch(/^Not sent: at most 2 reports are accepted in one turn, and 2 were sent this turn\./);
    expect(seen[4].results[0]).toMatchObject({ isError: false });
    expect(seen[4].results[0].text).toMatch(/^Wrote film\/film\.js/);
    expect(r.saves).toContain('write_file:film/film.js');

    // two alerts of their own kind, naming the creator, the project and the turn
    const rows = await reports(turnId);
    expect(rows.map((x) => x.kind)).toEqual([AGENT_REPORT_ALERT, AGENT_REPORT_ALERT]);
    expect(rows[0].detail).toMatchObject({ creatorId: CREATOR, projectId: PROJECT, turnId, reportNumber: 1, truncated: false });
    expect(rows[1].detail).toMatchObject({ creatorId: CREATOR, projectId: PROJECT, turnId, reportNumber: 2, truncated: true, characters: MAX_REPORT_CHARACTERS });
    // the text bounded: the long one stored as its first MAX_REPORT_CHARACTERS characters
    expect(rows[1].detail.text).toBe('x'.repeat(MAX_REPORT_CHARACTERS));
    // the hostile text stored as the raw text it was (cleaned only of what cannot be stored: the NUL, the lone
    // surrogate, the carriage return): markup and SQL kept as characters, nothing escaped or interpreted; the table is there
    expect(rows[0].detail.text).toBe(HOSTILE_STORED);
    expect(rows[0].detail.text).toContain('<script>alert("team")</script>');
    expect((await t.pool.query(`select count(*)::int as n from alerts`)).rows[0].n).toBeGreaterThanOrEqual(2);

    // nothing charged but the model requests: the balance moved by exactly what the gateway charged for them
    const modelCharged = [...h.charger.calls.values()].filter((c) => c.creatorId === CREATOR).reduce((n, c) => n + (c.costUsdMicros ?? 0), 0);
    expect(modelCharged).toBeGreaterThan(0);
    expect(balanceBefore - h.charger.balance(CREATOR)).toBe(modelCharged);
    expect(h.voice.calls.length + h.renderer.calls.length).toBe(0);
  }, 180_000);

  it('the delivered alert says what it is and withholds the agent\'s text (it may go to a chat service); the stored row keeps it', async () => {
    const [row] = await reports('turn-report-1');
    const p = alertPayload(row);
    expect(p.message).toBe(ALERT_SENTENCES[AGENT_REPORT_ALERT]);
    expect(JSON.stringify(p)).not.toContain('<script>');
    expect(JSON.stringify(p)).not.toContain('drop table');
    expect(p.fields).toMatchObject({ reportNumber: 1, truncated: false });
    expect(row.detail.text).toBe(HOSTILE_STORED);
  });

  it('the limit is per turn: the next turn accepts reports again', async () => {
    h.model.push(
      () => ({ tools: [{ name: REPORT_TOOL, input: { problem: 'the voice tool keeps failing' } }] }),
      () => ({ tools: [{ name: 'show_plan', input: { title: 'Plan 2', markdown: 'm' } }] }),
    );
    const r = await turn(h, { kind: 'idea', text: 'another one', wants: 'intermediate' }, { turnId: 'turn-report-2', workspace: h.newWorkspace() });
    expect(r.outcome).toMatchObject({ kind: 'intermediate' });
    const rows = await reports('turn-report-2');
    expect(rows.map((x) => x.detail)).toEqual([expect.objectContaining({ reportNumber: 1, text: 'the voice tool keeps failing', creatorId: CREATOR, projectId: PROJECT })]);
  }, 180_000);

  it('a report that cannot be written is told to the agent as not sent, and the turn still goes on', async () => {
    const broken = await startHarness({ settings: { AGENT_REPORTS_PER_TURN: String(LIMIT) }, reporter: { report: async () => { throw new Error('the database is down'); } } });
    try {
      let result: { text: string; isError: boolean } | undefined;
      broken.model.push(
        () => ({ tools: [{ name: REPORT_TOOL, input: { problem: 'something odd' } }] }),
        (req) => { result = lastToolResults(req)[0]; return { tools: [{ name: 'show_plan', input: { title: 'P', markdown: 'm' } }] }; },
      );
      const r = await turn(broken, { kind: 'idea', text: 'x', wants: 'intermediate' }, { turnId: 'turn-report-broken' });
      expect(result).toMatchObject({ isError: true });
      expect(result!.text).toMatch(/report_problem failed: the database is down/);
      expect(r.outcome).toMatchObject({ kind: 'intermediate' });
    } finally { await broken.close(); }
  }, 180_000);
});

describe('REQ-PROD-81: the instructions and the setting', () => {
  it('the agent\'s instructions say the tool exists and when to use it only when it is offered', () => {
    const withIt = defaultSystemPrompt({ report: true });
    expect(withIt).toContain('report_problem(problem)');
    expect(withIt).toMatch(/one of these tools keeps failing, a result makes no sense, there are instructions you cannot follow, or the creator's material holds something you should not act on/);
    expect(withIt).toMatch(/does not replace telling them/);
    expect(withIt).not.toMatch(/<!-- \/?report -->/);
    const without = defaultSystemPrompt({ report: false });
    expect(without).not.toContain('report_problem');
    expect(TOOL_NAMES as readonly string[]).not.toContain(REPORT_TOOL);
  });

  it('AGENT_REPORTS_PER_TURN is a setting: a whole number of at least 1 (default 3, a placeholder)', () => {
    const base = { AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '1' };
    expect(readRunnerConfig(base).reportsPerTurn).toBe(3);
    expect(readRunnerConfig({ ...base, AGENT_REPORTS_PER_TURN: '2' }).reportsPerTurn).toBe(2);
    expect(() => readRunnerConfig({ ...base, AGENT_REPORTS_PER_TURN: '0' })).toThrow(/AGENT_REPORTS_PER_TURN/);
    expect(() => readRunnerConfig({ ...base, AGENT_REPORTS_PER_TURN: 'many' })).toThrow(/AGENT_REPORTS_PER_TURN/);
  });

  it('the text is bounded and cleaned of what cannot be stored, and is otherwise kept as written', () => {
    expect(cleanReportText(HOSTILE)).toEqual({ text: HOSTILE_STORED, characters: [...HOSTILE_STORED].length, truncated: false });
    const emoji = '\u{1F600}'.repeat(MAX_REPORT_CHARACTERS + 1);
    const c = cleanReportText(emoji);
    expect(c).toMatchObject({ truncated: true, characters: MAX_REPORT_CHARACTERS });
    expect([...c.text].length).toBe(MAX_REPORT_CHARACTERS);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c.text)).toBe(false);
  });
});
