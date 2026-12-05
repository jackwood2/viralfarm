// docs/DECISIONS-REVIEW.md R-29 (REQ-TECH-70, REQ-PROD-58): at a normal stop the worker gave the billing proxy 2 s
// where lib/gateway/README.md asks for 30 s, so a model reply longer than that was cut and abandoned. Now one setting,
// WORKER_PROXY_CLOSE_GRACE_MS (default 30000), is the gateway's closeGraceMs and the grace the worker's shutdown gives
// it (tools/worker/run-worker.ts closeBillingProxy). A request to the model in flight at the stop (a stand-in provider
// that answers after 2.5 s, longer than the old 2 s) still gets its reply and is charged exactly once.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createGateway } from '../lib/gateway';
import { CreditsCharger, refund } from '../lib/credits';
import { closeBillingProxy, readProxyCloseGraceMs } from '../tools/worker/run-worker';
import { createLedgerTestDb, newCreator, project, env, type LedgerTestDb } from './helpers/credits-db';
import { startUpstream, messageJson, wireUsage, send, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';

let t: LedgerTestDb;
let up: Upstream;
beforeAll(async () => {
  t = await createLedgerTestDb('wproxygrace');
  up = await startUpstream();
});
afterAll(async () => { await up?.close(); await t?.drop(); });

const MODEL = 'claude-sonnet-5-5';

describe('the worker gives the billing proxy its grace at a stop', () => {
  it('WORKER_PROXY_CLOSE_GRACE_MS: default 30000, checked', () => {
    expect(readProxyCloseGraceMs({})).toBe(30_000);
    expect(readProxyCloseGraceMs({ WORKER_PROXY_CLOSE_GRACE_MS: '45000' })).toBe(45_000);
    expect(() => readProxyCloseGraceMs({ WORKER_PROXY_CLOSE_GRACE_MS: 'soon' })).toThrow(/WORKER_PROXY_CLOSE_GRACE_MS/);
    expect(() => readProxyCloseGraceMs({ WORKER_PROXY_CLOSE_GRACE_MS: '700000' })).toThrow(/WORKER_PROXY_CLOSE_GRACE_MS/);
  });

  it('the entry point uses the one setting for the gateway and for its shutdown; the old 2 s is gone', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'tools', 'worker', 'run-worker.ts'), 'utf8');
    expect(src).toMatch(/closeGraceMs: proxyGraceMs/);
    expect(src).toMatch(/closeBillingProxy\(gw, proxyGraceMs/);
    expect(src).not.toMatch(/graceMs: 2000/);
  });

  it('a request to the model in flight when the worker stops is answered and charged exactly once', async () => {
    const { creatorId } = await newCreator(t.pool);
    await refund(t.pool, { creatorId, microCredits: 1_000_000_000, givenBy: 'test', reason: 'test credits', idempotencyKey: `grace-${creatorId}` });
    up.handle(async (_req, res) => {
      await sleep(2_500);
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_grace' });
      res.end(messageJson(MODEL, wireUsage({ input: 1_000, output: 500 })));
    });
    const graceMs = readProxyCloseGraceMs({});
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-grace', charger: new CreditsCharger(t.pool, { env: env() }), closeGraceMs: graceMs });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    const token = gw.issueRunCredential({ creatorId, projectId: project() });
    const inFlight = send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, false) });
    await sleep(300); // the request has reached the provider
    const t0 = Date.now();
    await closeBillingProxy(gw, graceMs);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2_000); // it waited for the reply, past the old 2 s
    const r = await inFlight;
    expect(r.status).toBe(200);
    const calls = (await t.pool.query(`select outcome, entry_id from credit_model_calls where creator_id = $1`, [creatorId])).rows;
    expect(calls).toHaveLength(1);
    expect(calls[0].outcome).toBe('charged');
    const charges = (await t.pool.query(`select micro_credits from credit_entries where creator_id = $1 and kind = 'model'`, [creatorId])).rows;
    expect(charges).toHaveLength(1);
    expect(Number(charges[0].micro_credits)).toBeLessThan(0);
  }, 30_000);
});
