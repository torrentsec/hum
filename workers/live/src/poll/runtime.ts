// What polling inside the Durable Object needs from the Workers runtime
// (docs/SPEC.md §4.4): the network, bundled; the warm-up at module load; the
// TfL fetch; and the poller kept at module level, so that it outlives a
// hibernated object while the isolate lives.

import { env } from 'cloudflare:workers';
import { loadHeadways, loadNetwork, type Headways, type Network } from '@hum/engine';
import type { HeadwayFile, NetworkFile } from '@hum/geo';
import hwFile from '../../../../apps/web/public/geo/headways.v1.json';
import file from '../../../../apps/web/public/geo/network.v1.json';
import type { Poller } from './poller.ts';
import { tflLine, tflPath, type FetchLine, type FetchPath, type TflDeps } from './tfl.ts';
import { warmUp } from './warm.ts';

/** `POLL` is "on" only where the experiment runs (a Preview first; one loop per account). */
export const POLL_ON = (env as { POLL?: string }).POLL === 'on';

let net: Network | null = null;

/** The network build the web app serves, bundled at deploy time. */
export function network(): Network {
  net ??= loadNetwork(file as unknown as NetworkFile);
  return net;
}

let hw: Headways | null | undefined;

/** Timetabled trains per hour for gap heat (§5.8); null if built for another network. */
export function headways(): Headways | null {
  if (hw === undefined) hw = loadHeadways(hwFile as unknown as HeadwayFile, network());
  return hw;
}

/** The poller of this isolate, if one was made. */
export const shared: { poller: Poller | null } = { poller: null };

// Compile the engine now: module load does not count against the 10 ms.
if (POLL_ON) warmUp(network());

const deps: TflDeps = {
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
};

/** TfL, one line per request, retried as SPEC §4.4 says. Never logs the URL: it carries the key. */
export function tflFetch(key: string | undefined): FetchLine {
  return tflLine(key, deps);
}

/** TfL crowding, one try per request (§13.2). */
export function tflCrowd(key: string | undefined): FetchPath {
  return tflPath(key, deps);
}
