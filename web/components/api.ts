'use client';
// The pages' calls to our own routes. Same-origin fetches: the browser adds the Origin header the routes check.

export interface Answer<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  body: T & { error?: string; message?: string };
}

export async function postJson<T = Record<string, unknown>>(url: string, body: unknown): Promise<Answer<T>> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({}) as T) };
}

export async function getJson<T = Record<string, unknown>>(url: string): Promise<Answer<T>> {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) {
    window.location.href = '/sign-in';
  }
  return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({}) as T) };
}

/** A DELETE of one of our routes (no body; the browser adds the Origin header the route checks). */
export async function sendDelete<T = Record<string, unknown>>(url: string): Promise<Answer<T>> {
  const r = await fetch(url, { method: 'DELETE', credentials: 'same-origin' });
  return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({}) as T) };
}
