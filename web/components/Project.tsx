'use client';
// One project's page (REQ-PROD-74 to 77): the conversation in order, the step the agent is on while it works (asked for
// again every PROJECT_POLL_MS: no reload), the box to answer or ask for a change, the stop button, the latest video with
// its download link, the earlier versions, the paused-for-credits and fault states, and deleting the project after a
// confirmation (REQ-PROD-78).
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useRef, useState, type FormEvent } from 'react';
import { postJson, sendDelete } from './api';
import { usePoll } from './poll';

type Line =
  | { from: 'you'; at: string; kind: string; wants: string | null; text: string | null; version: number | null; references: number; marks: number; screening: string; refusal: string | null }
  | { from: 'agent'; at: string; outcome: string; text: string | null; title: string | null; markdown: string | null; summary: string | null; video: { live: boolean } | null };

export interface View {
  project: { id: string; title: string | null };
  status: string;
  statusLabel: string;
  working: boolean;
  step: string | null;
  stoppedByYou: boolean;
  lastOutcome: { kind: string; text?: string; title?: string; markdown?: string; summary?: string } | null;
  lastRefusal: { reason: string } | null;
  paused: { message: string; balanceText: string } | null;
  fault: { message: string; teamTold: boolean; returnedText: string } | null;
  mayDo: string[];
  video: { fileId: string; url: string; downloadUrl: string; expiresAt: string; codeVersion: number | null } | null;
  references: { id: string; width: number; height: number }[];
  conversation: Line[];
  versions: { version: number; createdAt: string; isLatestVideo: boolean; remakeable: boolean }[];
  balanceText: string;
}

const KIND: Record<string, string> = { idea: 'Your idea', answer: 'Your answer', notes: 'Your change', resume: 'You carried on', remake: 'You asked for an earlier version again' };

function LineView({ l }: { l: Line }) {
  if (l.from === 'you') {
    return (
      <li className="card you" data-from="you">
        <div className="muted">{KIND[l.kind] ?? 'You'} · {new Date(l.at).toLocaleString()}{l.wants ? ` · wanted ${l.wants === 'intermediate' ? 'a plan first' : 'the video'}` : ''}</div>
        {l.text && <p>{l.text}</p>}
        {l.kind === 'remake' && l.version !== null && <p>Make version {l.version} again (costs a render).</p>}
        {l.references > 0 && <p className="muted">With {l.references} picture{l.references > 1 ? 's' : ''}.</p>}
        {l.screening === 'refused' && <p className="error">Not sent to the agent: {l.refusal}</p>}
        {l.screening === 'failed' && <p className="error">This could not be checked, so it was not sent. Please send it again.</p>}
      </li>
    );
  }
  const head = ({ question: 'The agent asks', intermediate: 'The agent\'s plan', video: 'The agent made a video', out_of_credits: 'Paused', failed: 'Stopped', crashed: 'Interrupted', handed_over: 'Carried on', stopped: 'You stopped the work' } as Record<string, string>)[l.outcome] ?? 'The agent';
  return (
    <li className={`card agent${l.outcome === 'failed' ? ' fault' : ''}`} data-from="agent" data-outcome={l.outcome}>
      <div className="muted">{head} · {new Date(l.at).toLocaleString()}</div>
      {l.outcome === 'intermediate' ? (
        <>
          <h3>{l.title}</h3>
          <pre className="plan">{l.markdown}</pre>
        </>
      ) : l.outcome === 'video' ? (
        <p>{l.summary} {l.video && !l.video.live && <span className="muted">(an earlier version: its file is not kept)</span>}</p>
      ) : (
        l.text && <p>{l.text}</p>
      )}
    </li>
  );
}

export function ProjectPage({ initial, pollMs }: { initial: View; pollMs: number }) {
  const [v, setV] = useState(initial);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [video, setVideo] = useState(initial.video);
  const [confirming, setConfirming] = useState(false);
  const router = useRouter();
  const id = initial.project.id;

  const show = useCallback((body: View) => {
    setV(body);
    // The player's link is kept while it is the same video, so a refresh does not reset the player; if the link
    // expires under the player (a seek after MEDIA_LINK_SECONDS), onError below takes the latest one.
    setVideo((old) => (old && body.video && old.fileId === body.video.fileId ? old : body.video));
  }, []);
  // The whole view is asked for again when the page's link to the video is past half its life (a fresh one comes back).
  const linkEnds = useRef<number>(initial.video ? Date.parse(initial.video.expiresAt) : 0);
  linkEnds.current = v.video ? Date.parse(v.video.expiresAt) : 0;
  const refresh = usePoll<View>(`/api/projects/${id}`, pollMs, show, {
    stamped: true,
    wantFull: () => linkEnds.current > 0 && linkEnds.current - Date.now() < 120_000,
  });

  async function sendBody(body: Record<string, unknown>) {
    setBusy(true); setError(null); setNotice(null);
    const r = await postJson<{ message?: string }>(`/api/projects/${id}/send`, body);
    setBusy(false);
    if (r.ok) setNotice(r.body.message ?? 'Sent.');
    else setError(r.body.message ?? r.body.error ?? 'Something went wrong. Please try again.');
    await refresh();
    return r.ok;
  }

  const form = useRef<HTMLFormElement>(null);
  async function onSend(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const kind = v.lastOutcome?.kind === 'question' ? 'answer' : 'notes';
    if (await sendBody({ kind, text: f.get('text'), wants: f.get('wants') })) form.current?.reset();
  }

  async function stop() {
    setBusy(true); setError(null);
    const r = await postJson<{ message?: string }>(`/api/projects/${id}/stop`, {});
    setBusy(false);
    if (r.ok) setNotice(r.body.message ?? 'Stopping.');
    else setError(r.body.error ?? 'Something went wrong. Please try again.');
    await refresh();
  }

  // REQ-PROD-78: deleting asks first; work in progress is stopped by the server before the project is marked deleted.
  async function remove() {
    setBusy(true); setError(null);
    const r = await sendDelete<{ message?: string }>(`/api/projects/${id}`);
    setBusy(false);
    if (r.ok) { router.push('/'); router.refresh(); return; }
    setConfirming(false);
    setError(r.body.error ?? 'Something went wrong. Please try again.');
  }

  const canSend = v.mayDo.includes('send_answer') || v.mayDo.includes('send_notes');
  const asking = v.lastOutcome?.kind === 'question';
  return (
    <>
      <h1>{v.project.title || 'Untitled project'}</h1>
      <p>State: <span className="state" data-testid="state">{v.statusLabel}</span></p>

      {v.working && (
        <div className="card" data-testid="working">
          <p>The agent is working. Step: <strong data-testid="step">{v.step ?? 'Working on it'}</strong></p>
          <button type="button" onClick={stop} disabled={busy}>Stop the work</button>
        </div>
      )}

      {v.paused && (
        <div className="card paused" data-testid="paused">
          <p>{v.paused.message}</p>
          <p>It needs more credits to go on. Your balance: {v.paused.balanceText} credits.</p>
          <p><Link href="/credits">Add credits</Link>. The work goes on by itself from where it stopped once they arrive.</p>
          {v.mayDo.includes('resume') && <button type="button" onClick={() => sendBody({ kind: 'resume' })} disabled={busy}>Carry on now</button>}
        </div>
      )}

      {v.fault && (
        <div className="card fault" data-testid="fault">
          <p>{v.fault.message}</p>
          <p>Credits returned to you for this project so far: {v.fault.returnedText}.</p>
          {v.fault.teamTold && <p>The team has been told.</p>}
          {v.mayDo.includes('resume') && <button type="button" onClick={() => sendBody({ kind: 'resume' })} disabled={busy}>Try again</button>}
        </div>
      )}

      {video && (
        <div className="card" data-testid="video">
          <h2>The latest video</h2>
          <video controls preload="metadata" src={video.url} onError={() => { if (v.video && v.video.url !== video.url) setVideo(v.video); }} />
          <p><a href={(v.video ?? video).downloadUrl} download>Download the video</a> <span className="muted">(the link works for a few minutes; the page renews it)</span></p>
        </div>
      )}

      {v.versions.filter((x) => !x.isLatestVideo).length > 0 && (
        <div className="card" data-testid="versions">
          <h2>Earlier versions</h2>
          <p className="muted">Only the latest video file is kept. An earlier version can be made again from its saved code, at the price of a render.</p>
          <ul>
            {v.versions.filter((x) => !x.isLatestVideo).map((x) => (
              <li key={x.version}>
                Version {x.version} · {new Date(x.createdAt).toLocaleString()}{' '}
                {x.remakeable
                  ? <button type="button" disabled={busy || !canSend} onClick={() => sendBody({ kind: 'remake', version: x.version })}>Make this version again (costs a render)</button>
                  : <span className="muted">(never made into a video)</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <h2>Conversation</h2>
      <ol data-testid="conversation" className="conversation">
        {v.conversation.map((l, i) => <LineView key={i} l={l} />)}
      </ol>

      <form ref={form} onSubmit={onSend} className="card" aria-label="Send a message">
        <label>{asking ? 'Your answer' : 'Ask for a change'} <textarea name="text" required maxLength={8000} disabled={!canSend || busy} /></label>
        <fieldset disabled={!canSend || busy}>
          <legend>What do you want back?</legend>
          <label><input type="radio" name="wants" value="plan" /> A plan first</label>
          <label><input type="radio" name="wants" value="video" defaultChecked /> The video</label>
        </fieldset>
        <button type="submit" disabled={!canSend || busy}>{asking ? 'Send the answer' : 'Send'}</button>
        {!canSend && v.working && <p className="muted">The agent is working: you can send a message once it stops, or stop it now.</p>}
        {!canSend && !v.working && v.mayDo.includes('add_credits') && <p className="muted">Add credits to send a message.</p>}
      </form>
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {v.lastRefusal && <p className="error">Your last message was not sent to the agent: {v.lastRefusal.reason}</p>}

      <div className="card" data-testid="delete">
        {!confirming ? (
          <button type="button" onClick={() => setConfirming(true)} disabled={busy}>Delete this project</button>
        ) : (
          <>
            <p>Delete this project? It will no longer be listed or opened, and its video link stops working. {v.working ? 'The work on it is stopped first. ' : ''}Credits already used are not returned.</p>
            <button type="button" onClick={remove} disabled={busy}>Yes, delete it</button>{' '}
            <button type="button" onClick={() => setConfirming(false)} disabled={busy}>Keep it</button>
          </>
        )}
      </div>
    </>
  );
}
