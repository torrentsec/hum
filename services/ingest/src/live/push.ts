// The push to the live Worker (docs/SPEC.md §4.2 step 4): one envelope per
// tick, 8 s timeout, one retry on a network error or a 5xx. A failed push is
// never queued; the next tick sends fresh state. The token never appears in a
// returned error or a log line.

import type { FetchFn } from '../tfl/client.ts';

export interface EnvelopeParts {
  seq: number;
  sent: number;
  net: string;
  /** When this process started: a new value tells the Worker the delta encoder started over. */
  boot: number;
  snap: string;
  delta: string;
  overlays: unknown;
  health: unknown;
}

/** The envelope text. `snap` and `delta` ride as strings, so the Worker forwards them untouched. */
export function envelope(p: EnvelopeParts): string {
  return JSON.stringify({
    v: 1,
    seq: p.seq,
    sent: p.sent,
    net: p.net,
    boot: p.boot,
    snap: p.snap,
    delta: p.delta,
    overlays: p.overlays ?? null,
    health: p.health ?? null,
  });
}

export interface PushOptions {
  url: string;
  token: string;
  timeoutMs: number;
  /** Extra attempts after a network error or a 5xx. */
  retries?: number;
  fetchFn?: FetchFn;
}

export interface PushResult {
  ok: boolean;
  status: number;
  attempts: number;
  /** The Worker's answer on success (e.g. `{ok, action, sockets}`), or null. */
  body: unknown;
  error: string | null;
}

export async function push(body: string, options: PushOptions): Promise<PushResult> {
  const { url, token, timeoutMs, retries = 1, fetchFn = fetch } = options;
  let last: PushResult = { ok: false, status: 0, attempts: 0, body: null, error: 'not sent' };
  for (let attempt = 1; attempt <= 1 + retries; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      });
      let answer: unknown = null;
      try {
        answer = await res.json();
      } catch {
        answer = null;
      }
      last = {
        ok: res.ok,
        status: res.status,
        attempts: attempt,
        body: answer,
        error: res.ok ? null : `HTTP ${String(res.status)}`,
      };
      if (res.status < 500) return last;
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
      last = {
        ok: false,
        status: 0,
        attempts: attempt,
        body: null,
        error: message.split(token).join('***'),
      };
    }
  }
  return last;
}
