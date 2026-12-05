// What of ours is running on Modal, and ending it. Lists (or terminates) the running Sandboxes of the job app
// (MODAL_APP, default viralfarm-jobs) that carry every --tag given. Prints JSON. Starts nothing, costs nothing.
//
// Run from the repository root with ONLY Modal's token in the environment:
//   tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs list
//   tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs list --tag vf_prefix=vf-test-host-
//   tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs terminate --tag vf_prefix=vf-test-host-
//   tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs terminate --all      # every running Sandbox of the app
//   tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs state <sandbox id>
// The token is read by Modal's npm package from the environment; nothing here prints it.
import { ModalClient, NotFoundError } from 'modal';

const argv = process.argv.slice(2);
const cmd = argv[0];
const tags = {};
for (let i = 1; i < argv.length; i++) if (argv[i] === '--tag') { const [k, ...v] = argv[++i].split('='); tags[k] = v.join('='); }
const appName = process.env.MODAL_APP || 'viralfarm-jobs';
if (!['list', 'terminate', 'state'].includes(cmd)) { console.error('usage: sandboxes.mjs list|terminate [--tag k=v]... [--all] | state <id>'); process.exit(2); }
if (cmd === 'terminate' && !Object.keys(tags).length && !argv.includes('--all')) { console.error('refused: terminate needs --tag k=v or --all'); process.exit(2); }

const modal = new ModalClient();
try {
  if (cmd === 'state') {
    const sb = await modal.sandboxes.fromId(argv[1]);
    let status = null;
    try { status = (await modal.cpClient.sandboxGetStatus({ sandboxId: sb.sandboxId })).status ?? null; } catch { /* not offered */ }
    const code = await sb.poll();
    console.log(JSON.stringify({ id: sb.sandboxId, running: code === null, exitCode: code, reason: status?.terminationReasonStr ?? null, state: status?.stateStr ?? null }));
  } else {
    let app = null;
    try { app = await modal.apps.fromName(appName); } catch (e) { if (!(e instanceof NotFoundError)) throw e; }
    const out = [];
    if (app) {
      for await (const sb of modal.sandboxes.list({ appId: app.appId, ...(Object.keys(tags).length ? { tags } : {}) })) {
        if ((await sb.poll()) !== null) continue;
        const t = await sb.getTags();
        const row = { id: sb.sandboxId, tags: t };
        if (cmd === 'terminate') { await sb.terminate(); row.terminated = true; }
        out.push(row);
      }
    }
    console.log(JSON.stringify(out));
  }
} finally { modal.close(); }
