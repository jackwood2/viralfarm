// REQ-PROD-74 (docs/RTM.md): a project's page shows inputs, a question, a plan and a video in order; the working step
// appears without a reload; an answer, a change and a stop each reach the back end; no reasoning text is shown.
// Polling: the page asks GET /api/projects/:id every PROJECT_POLL_MS (3 s).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import type { RunTurnInput, RunTurnResult, TurnHooks } from '../lib/projects';
import { startProject, startWebApp, until, waitStatus, type WebApp } from './helpers/web-app';
import { scriptedWorker } from './helpers/web-scripted-worker';

let h: WebApp;
beforeAll(async () => { h = await startWebApp('prod74'); }, 600_000);
afterAll(async () => { await h?.close(); });

/** Marks the page so a reload (which would lose the mark) is detected. */
async function mark(page: Page): Promise<void> { await page.evaluate(() => { (window as unknown as { __kept: number }).__kept = 74; }); }
async function stillMarked(page: Page): Promise<boolean> { return page.evaluate(() => (window as unknown as { __kept?: number }).__kept === 74); }

describe('REQ-PROD-74: the conversation', () => {
  it('shows what was sent and what came back, in order: a question, a plan, a video; an answer and a change reach the back end', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 5000);
    // The dry model asks a question when the message holds ASK.
    const id = await startProject(s.page, h, { text: 'ASK: a film about the sea', wants: 'plan' });
    await waitStatus(h, id, ['awaiting_input']);
    await s.page.goto(`/projects/${id}`);
    await mark(s.page);
    expect(await s.page.locator('[data-from=agent][data-outcome=question]').textContent()).toContain('calm or wild');

    // The answer, asking for a plan.
    await s.page.getByLabel('Your answer').fill('Calm, at dawn.');
    await s.page.getByLabel('A plan first').check();
    await s.page.getByRole('button', { name: 'Send the answer' }).click();
    await expect.poll(() => s.page.locator('[data-outcome=intermediate]').count(), { timeout: 30_000 }).toBe(1);
    expect(await s.page.locator('[data-outcome=intermediate]').textContent()).toContain('Plan');

    // A change, asking for the video.
    await s.page.getByLabel('Ask for a change').fill('Good. Make it, a little faster.');
    await s.page.getByLabel('The video').check();
    await s.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => s.page.locator('[data-outcome=video]').count(), { timeout: 40_000 }).toBe(1);
    expect(await stillMarked(s.page)).toBe(true); // all of it without a reload

    const order = await s.page.locator('[data-testid=conversation] > li').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-from')}:${e.getAttribute('data-outcome') ?? ''}`));
    expect(order).toEqual(['you:', 'agent:question', 'you:', 'agent:intermediate', 'you:', 'agent:video']);
    const inputs = await h.db.pool.query(`select kind, wants from public.project_inputs where project_id = $1 order by created_at`, [id]);
    expect(inputs.rows).toEqual([
      { kind: 'idea', wants: 'intermediate' },
      { kind: 'answer', wants: 'intermediate' },
      { kind: 'notes', wants: 'video' },
    ]);
  });

  it('while the agent works, the page shows that it works and its step, without reloading, never its reasoning; stop reaches the back end', async () => {
    const s = await h.signedIn();
    await h.give(s.creatorId, 5000);
    let started = false;
    const w = await scriptedWorker(h, (sessions) => ({
      async runTurn(input: RunTurnInput, _hooks: TurnHooks): Promise<RunTurnResult> {
        const sessionId = `scripted-${input.turnId}`;
        // What the SDK would mirror into the conversation's record: thinking, text, and a tool call.
        await sessions.append(input.projectId, sessionId, [{
          type: 'assistant', uuid: `u-${input.turnId}`,
          message: { role: 'assistant', content: [
            { type: 'thinking', thinking: 'PRIVATE-REASONING-74 about the budget' },
            { type: 'text', text: 'PRIVATE-TEXT-74' },
            { type: 'tool_use', id: 't1', name: 'mcp__viralfarm__make_voice', input: { text: 'PRIVATE-NARRATION-74' } },
          ] },
        }]);
        started = true;
        await new Promise<void>((resolve) => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }); });
        return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
      },
    }));
    try {
      const id = await startProject(s.page, h, { text: 'A film that takes a while.', wants: 'video' });
      await s.page.goto(`/projects/${id}`);
      await mark(s.page);
      await until(async () => started, 30_000);
      await expect.poll(() => s.page.locator('[data-testid=step]').textContent(), { timeout: 15_000 }).toBe('Making the voiceover');
      expect(await s.page.locator('[data-testid=state]').textContent()).toBe('Working');
      const html = await s.page.content();
      for (const secret of ['PRIVATE-REASONING-74', 'PRIVATE-TEXT-74', 'PRIVATE-NARRATION-74']) expect(html).not.toContain(secret);
      const api = await (await s.page.request.get(`/api/projects/${id}`)).text();
      for (const secret of ['PRIVATE-REASONING-74', 'PRIVATE-TEXT-74', 'PRIVATE-NARRATION-74']) expect(api).not.toContain(secret);
      // While it works, a new message cannot be sent (lib/projects refuses it), and the page says so.
      expect(await s.page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true);

      await s.page.getByRole('button', { name: 'Stop the work' }).click();
      await expect.poll(() => s.page.locator('[data-testid=state]').textContent(), { timeout: 20_000 }).toBe('Stopped by you');
      expect(await stillMarked(s.page)).toBe(true);
      const turn = await h.db.pool.query(`select outcome, ours, outcome_detail from public.project_turns where project_id = $1`, [id]);
      expect(turn.rows).toHaveLength(1);
      // lib/projects' requestStop: the turn is recorded as stopped (the creator's stop, not a fault: the team is not
      // alerted), and the project waits for the creator
      expect(turn.rows[0].outcome).toBe('stopped');
      expect(turn.rows[0].ours).toBeNull();
      expect((await h.db.pool.query(`select status from public.projects where id = $1`, [id])).rows[0].status).toBe('awaiting_input');
      const alerts = await h.db.pool.query(`select count(*)::int as n from public.alerts where kind = 'project_turn_failed'`);
      expect(alerts.rows[0].n).toBe(0);
      expect(await s.page.locator('[data-testid=fault]').count()).toBe(0);
      // and the creator can send again
      expect(await s.page.getByRole('button', { name: 'Send', exact: true }).isEnabled()).toBe(true);
    } finally {
      await w.close();
    }
  });
});
