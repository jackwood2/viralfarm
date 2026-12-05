'use client';
// The list of the creator's projects with their states, and the form to start one (REQ-PROD-73).
import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { getJson } from './api';

export interface ProjectItem { id: string; title: string | null; createdAt: string; status: string; statusLabel: string; hasVideo: boolean }

export function ProjectsList({ initial, pollMs }: { initial: ProjectItem[]; pollMs: number }) {
  const [items, setItems] = useState(initial);
  useEffect(() => {
    const t = setInterval(async () => {
      const r = await getJson<{ projects?: ProjectItem[] }>('/api/projects');
      if (r.ok && r.body.projects) setItems(r.body.projects);
    }, pollMs);
    return () => clearInterval(t);
  }, [pollMs]);
  if (!items.length) return <p className="muted">No projects yet. Start one above.</p>;
  return (
    <ul data-testid="projects">
      {items.map((p) => (
        <li key={p.id} data-project-id={p.id}>
          <Link href={`/projects/${p.id}`}>{p.title || 'Untitled project'}</Link>{' '}
          <span className="state" data-testid="state">{p.statusLabel}</span>
          {p.hasVideo && <span data-testid="has-video"> · has a video</span>}
          <span className="muted"> · started {new Date(p.createdAt).toLocaleString()}</span>
        </li>
      ))}
    </ul>
  );
}

export function NewProjectForm({ maxPictures }: { maxPictures: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const files = form.getAll('pictures').filter((f) => f instanceof File && f.size > 0);
    if (files.length > maxPictures) { setError(`At most ${maxPictures} pictures for a project.`); return; }
    setBusy(true); setError(null);
    const r = await fetch('/api/projects', { method: 'POST', body: form, credentials: 'same-origin' });
    const body = await r.json().catch(() => ({}));
    setBusy(false);
    if (r.ok && body.projectId) { window.location.href = `/projects/${body.projectId}`; return; }
    setError(body.error ?? 'Something went wrong. Please try again.');
  }
  return (
    <form onSubmit={onSubmit} className="card" aria-label="Start a project">
      <h2>Start a project</h2>
      <label>Describe the video <textarea name="description" required maxLength={8000} /></label>
      <label>Reference pictures (optional, at most {maxPictures}) <input type="file" name="pictures" accept="image/png,image/jpeg,image/gif,image/webp" multiple /></label>
      <fieldset>
        <legend>What do you want first?</legend>
        <label><input type="radio" name="wants" value="plan" defaultChecked /> A plan first, to check before the video</label>
        <label><input type="radio" name="wants" value="video" /> Straight to the video</label>
      </fieldset>
      <button type="submit" disabled={busy}>{busy ? 'Starting…' : 'Start'}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
