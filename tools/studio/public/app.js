// ViralFarm studio page: plain JavaScript, no framework. Polls the local server; every text from the server is put in
// with textContent (never as HTML).
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) e.append(c instanceof Node ? c : String(c));
  return e;
};
const usd = (micros) => `$${(micros / 1e6).toFixed(4)}`;
const credits = (micro) => (Math.floor((micro / 1e6) * 100) / 100).toFixed(2);
const time = (iso) => new Date(iso).toLocaleString();

let current = null; // the project shown
let lastView = null;
let marks = []; // marks to send with the next notes
let region = null; // {x, y, w, h} in fractions of the picture
let phaseKey = '';

function showError(msg) {
  const e = $('error');
  e.textContent = msg;
  e.hidden = !msg;
  if (msg) setTimeout(() => { if (e.textContent === msg) e.hidden = true; }, 8000);
}

async function api(method, path, body, raw) {
  const opts = { method, headers: { 'x-studio': '1' } };
  if (raw) { opts.body = raw; opts.headers['content-type'] = raw.type || 'application/octet-stream'; }
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok && !(r.status === 409 && data && data.ok === false)) throw new Error(data.error || `${r.status}`);
  return data;
}

// ---------------------------------------------------------------------------------------------
// The bar: balance, spend, add credits
// ---------------------------------------------------------------------------------------------
async function refreshSummary() {
  const s = await api('GET', '/api/summary');
  $('mode').textContent = s.mode === 'dry' ? 'DRY RUN: nothing is spent' : 'REAL: spends money';
  $('renderer').textContent = `renderer: ${s.renderer}`;
  $('balance').textContent = s.balanceText;
  const sp = s.owner.spend;
  $('spent').textContent = usd(sp.totalUsdMicros);
  $('limit').textContent = usd(sp.limitUsdMicros);
  $('spentParts').textContent = `(model requests ${usd(sp.modelUsdMicros)} measured by the gateway over ${sp.measuredCalls} calls; voice and render ${usd(sp.toolsUsdMicros)}; unmeasured ${sp.unmeasuredCalls})`;
  $('limitReached').hidden = !sp.reached;
  for (const m of document.querySelectorAll('[data-max-credits]')) m.textContent = s.addCredits.maxText;
  for (const i of document.querySelectorAll('[data-add-credits] input')) i.max = String(Math.floor(s.addCredits.maxMicroCredits / 1e6));
  const ul = $('projects');
  ul.replaceChildren(...s.projects.map((p) => el('li', { class: p.id === current ? 'current' : '', onclick: () => openProject(p.id) },
    p.title || '(untitled)', ' ', el('span', { class: 'muted' }, `[${statusWord(p.status)}]`))));
}

const statusWord = (s) => ({ awaiting_input: 'waiting for you', queued: 'working', running: 'working', paused_no_credits: 'paused: out of credits', failed: 'failed' })[s] || s;

for (const f of document.querySelectorAll('[data-add-credits]')) {
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const n = Number(new FormData(f).get('credits'));
    try {
      await api('POST', '/api/credits', { credits: n });
      f.reset();
      await refresh();
    } catch (e) { showError(e.message); }
  });
}

$('newProject').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('POST', '/api/projects', { title: new FormData(ev.target).get('title') || undefined });
    ev.target.reset();
    await openProject(r.projectId);
  } catch (e) { showError(e.message); }
});

// ---------------------------------------------------------------------------------------------
// One project
// ---------------------------------------------------------------------------------------------
async function openProject(id) {
  if (current !== id) { marks = []; region = null; phaseKey = ''; }
  current = id;
  await refresh();
}

async function refreshProject() {
  if (!current) return;
  const v = await api('GET', `/api/projects/${current}`);
  lastView = v;
  const s = v.state;
  $('project').hidden = false;
  $('projectTitle').textContent = v.project.title || '(untitled project)';
  $('status').textContent = s.statusText;
  $('statusNote').textContent = s.statusText === 'working' ? 'the agent is working; this page refreshes itself' : '';
  $('paused').hidden = s.status !== 'paused_no_credits';
  $('resume').disabled = !s.mayDo.includes('resume');
  $('failed').hidden = s.status !== 'failed';
  $('failedText').textContent = s.lastOutcome && s.lastOutcome.kind === 'failed' ? `The last turn failed: ${s.lastOutcome.message || ''}` : 'The last turn failed.';
  $('retry').disabled = !s.mayDo.includes('resume');
  $('refusal').hidden = !s.lastRefusal;
  $('refusal').textContent = s.lastRefusal ? `Your last message was refused: ${s.lastRefusal.reason}` : '';

  renderConversation(v.conversation, s);
  renderVideo(s);
  renderVersions(v.versions);
  $('refsShown').replaceChildren(...(s.references.length ? [el('span', { class: 'muted' }, 'This project\'s reference pictures: ')] : []),
    ...s.references.map((r) => el('img', { class: 'thumb', src: r.url, alt: 'reference', title: `${r.width} x ${r.height}` })));

  const canSend = s.mayDo.includes('send_idea');
  $('sendButton').disabled = !canSend;
  $('sendNote').textContent = canSend ? '' : (s.mayDo.includes('wait') ? 'wait for the agent' : 'add credits first');
  // Choose what the input is, when the moment changes (the owner may change it).
  const key = `${s.status}:${v.conversation.length}`;
  if (key !== phaseKey) {
    phaseKey = key;
    const kind = !v.conversation.length ? 'idea' : s.lastOutcome && s.lastOutcome.kind === 'question' ? 'answer' : 'notes';
    for (const r of document.querySelectorAll('#sendForm input[name=kind]')) r.checked = r.value === kind;
  }
}

function renderConversation(items, s) {
  const ol = $('conversation');
  ol.replaceChildren(...items.map((i) => {
    if (i.from === 'you') {
      const what = i.kind === 'resume' ? 'You: carry on' : `You (${i.kind}${i.wants ? `, want back: ${i.wants === 'video' ? 'full video' : 'plan first'}` : ''})`;
      const li = el('li', { class: 'you' }, el('strong', {}, what), ' ', el('span', { class: 'muted' }, time(i.at)));
      if (i.text) li.append(el('pre', {}, i.text));
      if (i.referenceIds.length) li.append(el('div', { class: 'muted' }, `with ${i.referenceIds.length} reference picture(s)`));
      for (const m of i.marks) li.append(el('div', {}, markText(m)));
      if (i.screening === 'refused') li.append(el('div', { class: 'danger' }, `Refused: ${i.refusal}`));
      if (i.screening === 'failed') li.append(el('div', { class: 'danger' }, 'Could not be checked; send it again.'));
      return li;
    }
    const li = el('li', { class: 'agent' }, el('strong', {}, `Agent: ${agentWord(i.outcome)}`), ' ', el('span', { class: 'muted' }, time(i.at)));
    if (i.outcome === 'intermediate') li.append(el('div', {}, el('em', {}, i.title || '')), el('pre', {}, i.markdown || ''));
    else if (i.outcome === 'video') {
      li.append(el('pre', {}, i.summary || ''));
      li.append(el('div', { class: 'muted' }, i.video && i.video.live ? 'the video is in the player below' : 'an earlier video (not kept: only the latest is)'));
    } else if (i.text) li.append(el('pre', {}, i.text));
    return li;
  }));
}

const agentWord = (o) => ({ question: 'a question', intermediate: 'a plan', video: 'a video', out_of_credits: 'paused, out of credits', failed: 'failed', crashed: 'interrupted' })[o] || o;

function markText(m) {
  let t = `At ${Number(m.seconds).toFixed(2)} s: ${String(m.verdict).toUpperCase()}`;
  if (m.region) t += `, region x ${pct(m.region.x)} y ${pct(m.region.y)} w ${pct(m.region.w)} h ${pct(m.region.h)}`;
  if (m.note) t += `: "${m.note}"`;
  if (m.referenceId) t += ' (with a reference picture)';
  return t;
}
const pct = (f) => `${(f * 100).toFixed(1)}%`;

function renderVideo(s) {
  const area = $('videoArea');
  area.hidden = !s.latestVideo;
  if (!s.latestVideo) return;
  const v = $('video');
  if (v.dataset.fileId !== s.latestVideo.fileId) {
    v.dataset.fileId = s.latestVideo.fileId;
    v.src = s.latestVideo.url;
  }
  const sel = $('markRef');
  const have = [...sel.options].map((o) => o.value).join(',');
  const want = ['', ...s.references.map((r) => r.id)].join(',');
  if (have !== want) {
    sel.replaceChildren(el('option', { value: '' }, 'none'), ...s.references.map((r, n) => el('option', { value: r.id }, `picture ${n + 1} (${r.width} x ${r.height})`)));
  }
  renderMarks();
}

function renderMarks() {
  $('marks').replaceChildren(...marks.map((m, n) => el('li', {}, markText(m), ' ', el('button', { type: 'button', onclick: () => { marks.splice(n, 1); renderMarks(); } }, 'remove'))));
  $('regionText').textContent = region ? `x ${pct(region.x)} y ${pct(region.y)} w ${pct(region.w)} h ${pct(region.h)}` : 'whole frame';
  const r = $('rect');
  r.hidden = !region;
  if (region) Object.assign(r.style, { left: pct(region.x), top: pct(region.y), width: pct(region.w), height: pct(region.h) });
}

function addMark(verdict) {
  const v = $('video');
  v.pause();
  const m = { seconds: Math.round(v.currentTime * 1000) / 1000, verdict };
  const note = $('markNote').value.trim();
  if (note) m.note = note;
  if (region) m.region = { ...region };
  if ($('markRef').value) m.referenceId = $('markRef').value;
  marks.push(m);
  $('markNote').value = '';
  region = null;
  for (const r of document.querySelectorAll('#sendForm input[name=kind]')) r.checked = r.value === 'notes';
  renderMarks();
}
$('markUpload').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (!file || !current) return;
  try {
    const r = await api('POST', `/api/projects/${current}/references`, undefined, file);
    await refreshProject();
    $('markRef').value = r.referenceId;
  } catch (e) { showError(e.message); }
  ev.target.value = '';
});
$('markGood').addEventListener('click', () => addMark('good'));
$('markBad').addEventListener('click', () => addMark('bad'));
$('clearRegion').addEventListener('click', () => { region = null; renderMarks(); });
$('drawRegion').addEventListener('click', () => { $('video').pause(); $('overlay').classList.add('drawing'); });

// Dragging a rectangle on the picture: kept as fractions of the picture (0 to 1 from the left and top edges).
(() => {
  const overlay = $('overlay');
  let start = null;
  const frac = (ev) => {
    const b = $('video').getBoundingClientRect();
    const clamp = (x) => Math.min(1, Math.max(0, x));
    return { x: clamp((ev.clientX - b.left) / b.width), y: clamp((ev.clientY - b.top) / b.height) };
  };
  const toRegion = (a, b) => {
    const x = Math.min(a.x, b.x); const y = Math.min(a.y, b.y);
    const r4 = (n) => Math.floor(n * 10000) / 10000;
    return { x: r4(x), y: r4(y), w: r4(Math.abs(a.x - b.x)), h: r4(Math.abs(a.y - b.y)) };
  };
  overlay.addEventListener('mousedown', (ev) => { start = frac(ev); ev.preventDefault(); });
  overlay.addEventListener('mousemove', (ev) => { if (start) { region = toRegion(start, frac(ev)); renderMarks(); } });
  const end = (ev) => {
    if (!start) return;
    const r = toRegion(start, frac(ev));
    start = null;
    region = r.w > 0.005 && r.h > 0.005 ? r : null;
    overlay.classList.remove('drawing');
    renderMarks();
  };
  overlay.addEventListener('mouseup', end);
  overlay.addEventListener('mouseleave', end);
})();

function renderVersions(versions) {
  $('versions').replaceChildren(...versions.map((v) => el('tr', {},
    el('td', {}, String(v.version)), el('td', {}, time(v.createdAt)),
    el('td', {}, v.files.map((f) => `${f.role}:${f.path}`).join(', ')), el('td', {}, String(v.totalBytes)), el('td', {}, v.label || ''))));
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------
$('sendForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!current) return;
  const f = new FormData(ev.target);
  const kind = f.get('kind');
  const wants = f.get('wants');
  const text = String(f.get('text') || '').trim();
  const files = [...ev.target.refs.files];
  if (!kind) return showError('choose idea, answer or notes');
  if (!text) return showError('write something to send');
  if (kind === 'answer' && files.length) return showError('an answer carries no pictures: send them with notes');
  if (marks.length && kind !== 'notes') return showError('marks are sent with notes');
  try {
    $('sendButton').disabled = true;
    const referenceIds = [];
    for (const file of files) {
      const r = await api('POST', `/api/projects/${current}/references`, undefined, file);
      referenceIds.push(r.referenceId);
    }
    const input = { kind, text, wants };
    if (referenceIds.length) input.referenceIds = referenceIds;
    if (kind === 'notes' && marks.length) input.frameMarks = marks;
    const r = await api('POST', `/api/projects/${current}/send`, { input });
    if (!r.ok) {
      showError(r.reason === 'refused' ? `Refused: ${r.message}` : r.reason === 'no_credits' ? 'Out of credits: add credits first.' : 'Your message could not be checked just now; send it again.');
    } else {
      ev.target.reset();
      for (const x of document.querySelectorAll('#sendForm input[name=wants]')) x.checked = x.value === 'video';
      marks = [];
      renderMarks();
    }
    await refresh();
  } catch (e) { showError(e.message); await refresh().catch(() => {}); }
});

async function resume() {
  try {
    const r = await api('POST', `/api/projects/${current}/send`, { input: { kind: 'resume' } });
    if (!r.ok) showError(r.reason === 'no_credits' ? 'Out of credits: add credits first.' : `Not resumed: ${r.reason}`);
    await refresh();
  } catch (e) { showError(e.message); }
}
$('resume').addEventListener('click', resume);
$('retry').addEventListener('click', resume);

// ---------------------------------------------------------------------------------------------
// The team view
// ---------------------------------------------------------------------------------------------
async function refreshTeam() {
  const t = await api('GET', '/api/team');
  const kinds = ['model', 'screening', 'voice', 'renderer'];
  const table = (rep) => el('table', {},
    el('thead', {}, el('tr', {}, ...['kind', 'cost to us', 'credits charged', 'charged (USD value)', 'difference'].map((h) => el('th', {}, h)))),
    el('tbody', {}, ...[...kinds.map((k) => [k, rep.byKind[k]]), ['total', rep.total]].map(([k, l]) => el('tr', {},
      el('td', {}, k), el('td', {}, usd(l.providerCostUsdMicros)), el('td', {}, credits(l.microCreditsDeducted)),
      el('td', {}, usd(l.creditsValueUsdMicros)), el('td', {}, usd(l.differenceUsdMicros))))));
  const body = [el('h3', {}, 'The test customer, all projects'), table(t.customer), el('p', { class: 'muted' }, `Refunded: ${credits(t.customer.refundedMicroCredits)} credits`)];
  for (const p of t.projects) {
    body.push(el('h3', {}, `${p.title || '(untitled)'} `, el('span', { class: 'muted' }, p.id)), table(p.report));
    for (const f of p.failedTurns) body.push(el('div', { class: 'muted' }, `failed turn ${f.turnId} at ${time(f.endedAt)}: ${f.reason || ''}`));
  }
  body.push(el('h3', {}, 'Crash reports'));
  if (!t.crashes.length) body.push(el('p', { class: 'muted' }, 'none'));
  for (const c of t.crashes) {
    const row = el('div', { class: 'box warn' },
      `Turn ${c.turnId} (project ${c.projectId}) on ${c.worker}, ended ${time(c.endedAt)}: the turn cost ${usd(c.turnCostUsdMicros)} (${credits(c.turnMicroCredits)} credits); lost after its last save ${usd(c.lostCostUsdMicros)} (${credits(c.lostMicroCredits)} credits). `);
    if (c.refund) row.append(el('strong', {}, `Refunded ${credits(c.refund.microCredits)} credits by ${c.refund.givenBy}: ${c.refund.reason}`));
    else row.append(el('button', { onclick: async () => {
      const reason = prompt('Why is this refunded?', 'worker crash: lost work');
      if (!reason) return;
      try { await api('POST', '/api/team/refund', { turnId: c.turnId, reason }); await refresh(); } catch (e) { showError(e.message); }
    } }, 'Refund the lost work'));
    body.push(row);
  }
  $('teamBody').replaceChildren(...body);
}
$('teamRefresh').addEventListener('click', () => refreshTeam().catch((e) => showError(e.message)));

// ---------------------------------------------------------------------------------------------
async function refresh() {
  await refreshSummary();
  await refreshProject();
}
refresh().then(() => refreshTeam()).catch((e) => showError(e.message));
setInterval(() => { refresh().catch((e) => showError(e.message)); }, 2000);
setInterval(() => { refreshTeam().catch(() => {}); }, 10000);
