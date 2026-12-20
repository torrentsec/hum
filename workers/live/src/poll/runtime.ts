// What polling inside the Durable Object needs from the Workers runtime
// (docs/SPEC.md §4.4): the network, bundled; the warm-up at module load; the
// TfL fetch; and the poller kept at module level, so that it outlives a
// hibernated object while the isolate lives.

import { env } from 'cloudflare:workers';
import { loadNetwork, type Network } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import file from '../../../../apps/web/public/geo/network.v1.json';
import type { Fetched, FetchLines, Poller } from './poller.ts';
import { warmUp } from './warm.ts';

/** `POLL` is "on" only where the experiment runs (a Preview first; one loop per account). */
export const POLL_ON = (env as { POLL?: string }).POLL === 'on';

let net: Network | null = null;

/** The network build the web app serves, bundled at deploy time. */
export function network(): Network {
  net ??= loadNetwork(file as unknown as NetworkFile);
  return net;
}

/** The poller of this isolate, if one was made. */
export const shared: { poller: Poller | null } = { poller: null };

// Compile the engine now: module load does not count against the 10 ms.
if (POLL_ON) warmUp(network());

const TFL = 'https://api.tfl.gov.uk';
const TIMEOUT_MS = 8_000;

/**
 * `/Line/{ids}/Arrivals` for a slice, with the optional `app_key`. Never logs or
 * returns the URL: it carries the key.
 */
export function tflFetch(key: string | undefined): FetchLines {
  return async (ids: readonly string[]): Promise<Fetched> => {
    const query = key ? `?app_key=${encodeURIComponent(key)}` : '';
    const url = `${TFL}/Line/${ids.map(encodeURIComponent).join(',')}/Arrivals${query}`;
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const receivedAt = Date.now();
      const header = res.headers.get('date');
      const date = header === null ? NaN : Date.parse(header);
      const text = await res.text();
      const base = { status: res.status, receivedAt, date: Number.isFinite(date) ? date : null };
      if (!res.ok) return { ...base, ok: false, body: null, error: `HTTP ${String(res.status)}` };
      return { ...base, ok: true, body: JSON.parse(text) as unknown, error: null };
    } catch (e) {
      const error = e instanceof Error ? e.name : 'error';
      return { ok: false, status: 0, receivedAt: Date.now(), date: null, body: null, error };
    }
  };
}
