// Verifier (docs/ORCHESTRATION.md, role 3), fix-rounds pass, 2026-12-04: the gateway's spill file with its keyed
// checksum after fe411a6 (`spillKey`: an HMAC on each line; a line whose checksum does not hold is not settled, is
// kept in <spill>.rejected and raised as gateway_spill_rejected). Report: docs/verification/fix-rounds-2026-12-04.md.
// lib/credits' CreditsCharger on a real database; the database is made unreachable for the settlements by a pool that
// refuses them, as the fourth pass did. FAULT tests fail now; RISK tests pass and record what a reader would not
// expect; the rest pass. Nothing talks to a real provider.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { startUpstream, send, jsonReply, messageJson, wireUsage, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { createGateway, type Charger, type GatewayLogEntry } from '../lib/gateway';
import { CreditsCharger, balance, purchaseCredits, raiseOpenModelCalls, settleModelCallByHand } from '../lib/credits';

const KEY = 'sk-ant-verify5-spill-0000';
const SPILL_KEY = 'verify5-spill-key-0123456789abcdef-0001';
const OTHER_KEY = 'verify5-spill-key-0123456789abcdef-0002';
const SONNET_3000 = wireUsage({ input: 1000, output: 100 }); // 3,000 millionths of a dollar = 6 credits at the test rate
let t: LedgerTestDb;
let up: Upstream;
let dir: string;
beforeAll(async () => {
  t = await createLedgerTestDb('gverify5spill', { poolSize: 20 });
  up = await startUpstream();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gw5-spill-'));
});
afterAll(async () => {
  await up?.close();
  await t?.drop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const buy = (creatorId: string, microCredits: number) => purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });
const outcomes = async (creatorId: string) => (await t.pool.query(`select call_id, outcome from credit_model_calls where creator_id = $1`, [creatorId])).rows.map((r) => [r.call_id, r.outcome]);
const rejectedAlerts = async (creatorId: string) =>
  (await t.pool.query(`select detail from alerts where kind = 'gateway_spill_rejected' and detail->>'creatorId' = $1`, [creatorId])).rows.map((r) => r.detail);

/** `n` calls answered while every settlement fails; the gateway closes with them spilled under `spillKey`. */
async function spilled(n: number, spillKey: string | undefined, spillFile = path.join(dir, `s-${key()}.jsonl`)) {
  const { creatorId } = await newCreator(t.pool);
  await buy(creatorId, 100 * CREDIT);
  const real = new CreditsCharger(t.pool, { env: env() });
  const refused = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED (database unreachable)'), { code: 'ECONNREFUSED' }));
  const split: Charger = { canSpend: (c) => real.canSpend(c), openCall: (c) => real.openCall(c), closeCall: refused, abandonCall: refused };
  const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: split, closeRetryDelaysMs: [5], spillFile, ...(spillKey ? { spillKey } : {}) });
  const url = (await g.listen(0, '127.0.0.1')).url;
  const token = g.issueRunCredential({ creatorId, projectId: project() });
  up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
  for (let i = 0; i < n; i++) expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
  await g.settled();
  await g.close();
  const text = fs.readFileSync(spillFile, 'utf8');
  return { creatorId, spillFile, text, lines: text.trim().split('\n') };
}
const replayer = (spillFile: string, spillKey?: string, logs?: GatewayLogEntry[]) =>
  createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(t.pool, { env: env() }), spillFile, ...(spillKey ? { spillKey } : {}), ...(logs ? { log: (e) => logs.push(e) } : {}) });

describe('gateway fix-rounds: the spill file\'s keyed checksum', () => {
  it('a line written by another gateway under the same key (a second process of the same deployment) is settled once; replayed again by a third, nothing more; the same line under another deployment\'s key is rejected, kept aside and raised', async () => {
    const a = await spilled(2, SPILL_KEY);
    // another process with the same key replays the first gateway's file
    expect(await replayer(a.spillFile, SPILL_KEY).replaySpill()).toEqual({ replayed: 2, failed: 0, dropped: 0 });
    fs.writeFileSync(a.spillFile, a.text);
    // replayed again: closeCall of a call already charged at that cost is a no-op (counted "replayed"), nothing deducted
    expect((await replayer(a.spillFile, SPILL_KEY).replaySpill()).failed).toBe(0);
    expect(await balance(t.pool, a.creatorId)).toBe(88 * CREDIT);
    const b = await spilled(1, OTHER_KEY);
    expect(await replayer(b.spillFile, SPILL_KEY).replaySpill()).toEqual({ replayed: 0, failed: 0, dropped: 1 });
    expect(fs.readFileSync(`${b.spillFile}.rejected`, 'utf8').trim()).toBe(b.lines[0]);
    expect((await rejectedAlerts(b.creatorId)).map((d) => d.claimedCostUsdMicros)).toEqual([3000]);
    expect(await balance(t.pool, b.creatorId)).toBe(100 * CREDIT);
  });

  it('RISK: a key rotated while lines written under the old key wait in the file: every such line is rejected at the next start (kept in .rejected, raised gateway_spill_rejected with its claimed cost), so each call stays open with nothing deducted until raiseOpenModelCalls raises it and the team settles it by hand at the claimed cost; nothing accepts the old key alongside the new one', async () => {
    const a = await spilled(2, SPILL_KEY);
    expect(await replayer(a.spillFile, OTHER_KEY).replaySpill()).toEqual({ replayed: 0, failed: 0, dropped: 2 });
    expect((await outcomes(a.creatorId)).map((o) => o[1])).toEqual(['open', 'open']);
    const alerts = await rejectedAlerts(a.creatorId);
    expect(alerts.map((d) => d.claimedCostUsdMicros)).toEqual([3000, 3000]);
    const raised = await raiseOpenModelCalls(t.pool, { now: new Date(Date.now() + 3 * 3_600_000), env: env() });
    expect(raised.filter((r) => r.creatorId === a.creatorId)).toHaveLength(2);
    for (const d of alerts) await settleModelCallByHand(t.pool, { callId: d.callId, costUsdMicros: d.claimedCostUsdMicros, settledBy: 'team', reason: 'spill line under the old key' }, { env: env() });
    expect(await balance(t.pool, a.creatorId)).toBe(88 * CREDIT);
  });

  it('RISK: a line cut short (the process killed mid-append) is neither settled nor kept: it is dropped from the file with only a spill.unreadable log line (no .rejected copy, no alert naming the call or its cost); the call stays open and is raised by raiseOpenModelCalls after OPEN_MODEL_CALL_ALERT_MINUTES, its measured cost then only in the earlier log line', async () => {
    const a = await spilled(2, SPILL_KEY);
    fs.writeFileSync(a.spillFile, `${a.lines[0]}\n${a.lines[1].slice(0, a.lines[1].length - 20)}`);
    const logs: GatewayLogEntry[] = [];
    expect(await replayer(a.spillFile, SPILL_KEY, logs).replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 1 });
    expect(logs.filter((l) => l.event === 'spill.unreadable')).toHaveLength(1);
    expect(fs.existsSync(`${a.spillFile}.rejected`)).toBe(false);
    expect(fs.existsSync(a.spillFile)).toBe(false);
    expect(await rejectedAlerts(a.creatorId)).toEqual([]);
    expect((await outcomes(a.creatorId)).map((o) => o[1]).sort()).toEqual(['charged', 'open']);
  });

  it('a cost raised, a creator swapped, a call id swapped between two signed lines, or a mac moved to another line: each rejected, nothing deducted for it; fields reordered or the line re-serialised with other spacing still hold (the checksum is over the values, not the bytes)', async () => {
    const a = await spilled(3, SPILL_KEY);
    const [l0, l1, l2] = a.lines.map((l) => JSON.parse(l));
    const raised = { ...l0, close: { ...l0.close, costUsdMicros: 1 } };
    const swappedId = { ...l1, close: { ...l1.close, callId: l0.close.callId } };
    const movedMac = { ...l0, mac: l1.mac };
    const reordered = Object.fromEntries(Object.entries(l2).reverse());
    fs.writeFileSync(a.spillFile, [JSON.stringify(raised), JSON.stringify(swappedId), JSON.stringify(movedMac), JSON.stringify(reordered, null, 0).replace(/,/g, ', ')].join('\n') + '\n');
    expect(await replayer(a.spillFile, SPILL_KEY).replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 3 });
    const out = Object.fromEntries(await outcomes(a.creatorId));
    expect([out[l0.close.callId], out[l1.close.callId], out[l2.close.callId]]).toEqual(['open', 'open', 'charged']);
    expect(await balance(t.pool, a.creatorId)).toBe(94 * CREDIT);
  });

  it('RISK: with a spillKey, one line that is the JSON value null makes replaySpill() throw (the checksum is computed on it before its shape is checked): the start-up step fails, and the other lines stay in a "<spill>.replaying-*" file no later replay reads, so their calls are settled only by hand after raiseOpenModelCalls raises them. Without a key the same line is dropped and the rest replayed. Only someone who can write the file can put such a line there', async () => {
    const a = await spilled(1, SPILL_KEY);
    fs.writeFileSync(a.spillFile, `null\n${a.lines[0]}\n`);
    const err = await replayer(a.spillFile, SPILL_KEY).replaySpill().then(() => 'no error', (e) => String(e));
    expect(err).toMatch(/TypeError/);
    expect(fs.readdirSync(path.dirname(a.spillFile)).some((f) => f.startsWith(`${path.basename(a.spillFile)}.replaying-`))).toBe(true);
    expect((await outcomes(a.creatorId)).map((o) => o[1])).toEqual(['open']);
    // without a key: dropped, the rest replayed
    const b = await spilled(1, undefined);
    fs.writeFileSync(b.spillFile, `null\n${b.lines[0]}\n`);
    expect(await replayer(b.spillFile).replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 1 });
  });

  it('RISK: the gateway opens the spill path following a link and sets the mode of what it opened to 600: if the spill file\'s folder is writable by another user, a link placed there makes the gateway append settlement lines to, and narrow the mode of, any file the gateway may write (the README asks only that the FILE be writable by the gateway alone)', async () => {
    const victim = path.join(dir, `victim-${key()}.conf`);
    fs.writeFileSync(victim, 'setting = 1\n', { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    const link = path.join(dir, `linked-${key()}.jsonl`);
    fs.symlinkSync(victim, link);
    await spilled(1, SPILL_KEY, link);
    const after = fs.readFileSync(victim, 'utf8');
    expect(after.startsWith('setting = 1\n')).toBe(true);
    expect(after.split('\n').filter(Boolean)).toHaveLength(2);
    expect(fs.statSync(victim).mode & 0o777).toBe(0o600);
  });

  it('modes: a spill file and its .rejected file that already exist world-writable are set to 600 by the gateway\'s next append; a replay that only reads leaves the spill file renamed aside and removed, never readable by others in a new file', async () => {
    const a = await spilled(1, SPILL_KEY);
    const forged = JSON.stringify({ ...JSON.parse(a.lines[0]), mac: '0'.repeat(64) });
    fs.writeFileSync(a.spillFile, `${forged}\n`);
    fs.chmodSync(a.spillFile, 0o666);
    fs.writeFileSync(`${a.spillFile}.rejected`, '');
    fs.chmodSync(`${a.spillFile}.rejected`, 0o666);
    await replayer(a.spillFile, SPILL_KEY).replaySpill();
    expect(fs.statSync(`${a.spillFile}.rejected`).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(a.spillFile)).toBe(false);
    // a new spill into a world-writable existing file: narrowed at the append
    fs.writeFileSync(a.spillFile, '');
    fs.chmodSync(a.spillFile, 0o666);
    await spilled(1, SPILL_KEY, a.spillFile);
    expect(fs.statSync(a.spillFile).mode & 0o777).toBe(0o600);
  });
});
