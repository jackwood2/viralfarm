// REQ-TECH-73: a request is tied to its creator and project by a credential the gateway issued for that one run.
//
// RTM: "a request with one run's credential is charged to that run's creator whatever session header it carries;
// no credential, a forged one, or an ended run's is refused".
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, requestBody, type Upstream } from './helpers/gateway';

let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
let logs: GatewayLogEntry[];

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  logs = [];
  charger = new FakeCharger({ alice: 1_000_000, bob: 1_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-73', charger, log: (e) => logs.push(e) });
  url = (await gw.listen(0, '127.0.0.1')).url;
  up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 100, output: 10 })))); // 300 a call
});

const H = (cred: string[], session?: string) => [...cred, 'anthropic-version', '2023-06-01', 'content-type', 'application/json', ...(session ? ['x-claude-code-session-id', session, 'x-claude-code-agent-id', session] : [])];

describe('REQ-TECH-73 a request is attributed by the run credential only', () => {
  it("each run's requests are charged to its own creator and project, whatever session header they carry", async () => {
    const ta = gw.issueRunCredential({ creatorId: 'alice', projectId: 'pa' });
    const tb = gw.issueRunCredential({ creatorId: 'bob', projectId: 'pb' });
    // alice's run claims bob's session, bob's run claims alice's, and one has none at all
    await send(url, { headers: H(['x-api-key', ta], 'session-of-bob'), body: requestBody('claude-sonnet-5-5', false) });
    await send(url, { headers: H(['authorization', `Bearer ${tb}`], 'session-of-alice'), body: requestBody('claude-sonnet-5-5', false) });
    await send(url, { headers: H(['x-api-key', ta]), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(charger.list().map((c) => `${c.creatorId}/${c.projectId}/${c.costUsdMicros}`)).toEqual(['alice/pa/300', 'bob/pb/300', 'alice/pa/300']);
    expect(charger.balance('alice')).toBe(1_000_000 - 600);
    expect(charger.balance('bob')).toBe(1_000_000 - 300);
    // the session header is recorded, not trusted
    const opened = logs.filter((l) => l.event === 'call.opened');
    expect(opened.map((l) => [l.creatorId, l.clientSessionId])).toEqual([['alice', 'session-of-bob'], ['bob', 'session-of-alice'], ['alice', null]]);
  });

  it('no credential, a forged one, an empty one or a malformed Authorization: refused with 401, nothing forwarded or recorded', async () => {
    const real = gw.issueRunCredential({ creatorId: 'alice', projectId: 'pa' });
    const cases: string[][] = [
      [],
      ['x-api-key', 'vfrun_forged'],
      ['x-api-key', real.slice(0, -1) + (real.endsWith('A') ? 'B' : 'A')],
      ['x-api-key', ''],
      ['authorization', 'Bearer '],
      ['authorization', `Basic ${real}`],
      ['authorization', real],
      ['x-api-key', 'sk-ant-test-73'], // the provider's own key is not a run credential
    ];
    for (const cred of cases) {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        const r = await send(url, { path, headers: H(cred, 'some-session'), body: requestBody('claude-sonnet-5-5', false) });
        expect(r.status, JSON.stringify(cred)).toBe(401);
        expect(JSON.parse(r.body.toString())).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
        expect(r.headers['x-should-retry']).toBe('false');
      }
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
    expect(charger.canSpendAsked).toEqual([]);
  });

  it("an ended run's credential is refused; the others keep working", async () => {
    const ta = gw.issueRunCredential({ creatorId: 'alice', projectId: 'pa' });
    const tb = gw.issueRunCredential({ creatorId: 'bob', projectId: 'pb' });
    expect((await send(url, { headers: H(['x-api-key', ta]), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    gw.endRun(ta);
    gw.endRun(ta); // ending twice is harmless
    expect((await send(url, { headers: H(['x-api-key', ta]), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(401);
    expect((await send(url, { headers: H(['authorization', `Bearer ${ta}`]), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(401);
    expect((await send(url, { headers: H(['x-api-key', tb]), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    expect(up.requests).toHaveLength(2);
    expect(charger.list().map((c) => c.creatorId)).toEqual(['alice', 'bob']);
  });

  it('two credentials that disagree are refused, not resolved in favour of either', async () => {
    const ta = gw.issueRunCredential({ creatorId: 'alice', projectId: 'pa' });
    const tb = gw.issueRunCredential({ creatorId: 'bob', projectId: 'pb' });
    for (const cred of [['x-api-key', ta, 'authorization', `Bearer ${tb}`], ['x-api-key', ta, 'authorization', 'Bearer vfrun_forged'], ['x-api-key', ta, 'x-api-key', tb]]) {
      const r = await send(url, { headers: H(cred), body: requestBody('claude-sonnet-5-5', false) });
      expect(r.status).toBe(401);
    }
    // the same credential in both headers is fine
    const ok = await send(url, { headers: H(['x-api-key', ta, 'authorization', `Bearer ${ta}`]), body: requestBody('claude-sonnet-5-5', false) });
    expect(ok.status).toBe(200);
    await gw.settled();
    expect(up.requests).toHaveLength(1);
  });

  it('credentials are unguessable: long, random, distinct per run, and carry nothing about the creator or project', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const t = gw.issueRunCredential({ creatorId: 'creator-alice-0001', projectId: 'project-cat-video-0001' });
      expect(t).toMatch(/^vfrun_[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
      expect(t).not.toContain('creator-alice');
      expect(t).not.toContain('project-cat');
      tokens.add(t);
    }
    expect(tokens.size).toBe(200);
    expect(() => gw.issueRunCredential({ creatorId: '', projectId: 'pa' })).toThrow();
    expect(() => gw.issueRunCredential({ creatorId: 'alice', projectId: '' })).toThrow();
  });
});
