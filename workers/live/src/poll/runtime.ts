// What polling inside the Durable Object needs from the Workers runtime
// (docs/SPEC.md §4.4): the network, bundled; the warm-up at module load; the
// TfL fetch; and the poller kept at module level, so that it outlives a
// hibernated object while the isolate lives.

import { env } from 'cloudflare:workers';
import { loadNetwork, type Network } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import file from '../../../../apps/web/public/geo/network.v1.json';
import type { Poller } from './poller.ts';
import { tflLine, type FetchLine } from './tfl.ts';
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

/** TfL, one line per request, retried as SPEC §4.4 says. Never logs the URL: it carries the key. */
export function tflFetch(key: string | undefined): FetchLine {
  return tflLine(key, {
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    timer: (ms, fire) => {
      const id = setTimeout(fire, ms);
      return () => {
        clearTimeout(id);
      };
    },
    random: () => Math.random(),
  });
}
