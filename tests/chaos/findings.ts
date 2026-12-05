// The findings: scenarios whose checks failed when the suite was run, with what was seen. A scenario listed here gets a
// test titled "FAULT (<severity>) <title>" that FAILS while the product behaves this way: it is left failing on purpose
// (the suite does not fix product code). Remove an entry when the product is fixed and its scenario passes.
// `seen`: the commit and the dirty state of the tree (other agents were editing lib/ and web/ uncommitted) it was seen on.
// The full account, with seeds and reproductions: docs/handover/chaos-suite.md.
export interface Finding { severity: 'critical' | 'high' | 'medium' | 'low'; title: string; seen: string }

const DB_CRASH = 'a dropped database connection kills the worker and the scheduler (an unhandled pg "error" event on a checked-out lib/db client); the worker also refuses to start while the database is down';
const CRASH_LEFTOVERS = 'a crashed turn leaves its workspace and the Agent SDK scratch folder on the worker\'s disk for ever, and a model reply billed as the worker died stays uncharged (left to an alert)';
const NOT_TOLD = 'nothing tells the team (no alert, no health flag)';

export const FINDINGS: Record<string, Finding> = {
  'db-restart': { severity: 'high', title: DB_CRASH, seen: 'e0d2d0d+dirty (seed 1), cd5aa42+dirty (seed 2), 9ec6694+5 files (seed 1: both workers and the scheduler down at once)' },
  'db-drop': { severity: 'high', title: DB_CRASH, seen: 'cd5aa42+dirty (seed 2)' },
  'db-unreachable': { severity: 'high', title: `${DB_CRASH}; once, the project then resumed from a conversation record missing entries and the agent worked without the creator's idea`, seen: 'e0d2d0d+dirty and cd5aa42+dirty (seed 1); passed with seed 2' },
  'pair-worker-kill+db-restart': { severity: 'high', title: DB_CRASH, seen: 'cd5aa42+dirty (seed 1)' },
  'pair-deploy+db-restart': { severity: 'high', title: `${DB_CRASH}; ${CRASH_LEFTOVERS}`, seen: 'cd5aa42+dirty (seed 1)' },
  'model-hang-one-creator': { severity: 'high', title: 'one creator\'s hung model calls hold every worker (one turn each), so every other creator\'s work and all new work stop until the gateway\'s 10-minute stall limit', seen: 'cd5aa42+dirty (seed 1)' },
  'worker-kill-one': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'e0d2d0d+dirty (seed 1)' },
  'worker-kill-all': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'e0d2d0d+dirty (seed 1)' },
  'gateway-kill-mid-request': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'e0d2d0d+dirty (seed 1)' },
  'pair-worker-kill+store-fail': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'cd5aa42+dirty (seed 1)' },
  'pair-worker-kill+scheduler-kill': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'cd5aa42+dirty (seed 1)' },
  'pair-web+worker-a-kill': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'cd5aa42+dirty (seed 1)' },
  'pair-model-hang+worker-kill': { severity: 'medium', title: CRASH_LEFTOVERS, seen: 'cd5aa42+dirty (seed 1)' },
  'worker-all-down': { severity: 'medium', title: `every worker down: ${NOT_TOLD} while projects wait; ${CRASH_LEFTOVERS}`, seen: 'e0d2d0d+dirty (seed 1)' },
  'web-kill': { severity: 'medium', title: `the web server killed: ${NOT_TOLD}`, seen: 'e0d2d0d+dirty (seed 1)' },
  'model-error': { severity: 'medium', title: `the model provider failing for everyone: ${NOT_TOLD}`, seen: 'cd5aa42+dirty (seed 1)' },
  'model-overloaded': { severity: 'medium', title: `the model provider overloaded for everyone: ${NOT_TOLD}`, seen: 'cd5aa42+dirty (seed 1)' },
  'model-slow': { severity: 'low', title: `the model provider slow: ${NOT_TOLD}`, seen: 'cd5aa42+dirty (seed 1)' },
  'voice-slow': { severity: 'low', title: `the voice provider slow: ${NOT_TOLD}`, seen: 'cd5aa42+dirty (seed 1)' },
  'scheduler-kill': { severity: 'low', title: `the scheduler killed and restarted: ${NOT_TOLD}`, seen: 'e0d2d0d+dirty (seed 1)' },
  'clock-jump': { severity: 'low', title: `a machine's clock jumping hours: ${NOT_TOLD}`, seen: 'cd5aa42+dirty (seed 1)' },
  'pay-web-kill-mid-webhook': { severity: 'low', title: `the web server killed in the middle of Stripe's notice: ${NOT_TOLD} (the plan was granted exactly once)`, seen: 'bd7dfac+dirty (seed 3)' },
  'pay-stripe-slow': { severity: 'low', title: `Stripe slow: ${NOT_TOLD}`, seen: 'bd7dfac+dirty (seed 3)' },
  'store-lie_upload': { severity: 'low', title: 'an upload the store answered "stored" but lost is recorded as saved and never checked: saved files are missing', seen: 'bd7dfac+dirty (seed 2)' },
};
